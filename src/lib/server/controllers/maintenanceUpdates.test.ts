import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// KENER-160: progress posts on one maintenance occurrence.

// TEST_DATABASE_URL=postgresql://… or mysql://… runs this file on that engine instead of in-memory SQLite.
vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});
vi.mock("$lib/server/db/db", async () => {
  const { default: DbImpl } = await import("$lib/server/db/dbimpl");
  if (process.env.TEST_DATABASE_URL) {
    const { default: knexOb } = await import("../../../../knexfile");
    return { default: new DbImpl(knexOb) };
  }
  return {
    default: new DbImpl({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true }),
  };
});
vi.mock("$lib/server/cache/cache", () => ({
  getCache: async (_key: string, fetcher?: () => unknown) => (fetcher ? await fetcher() : null),
  setCache: async () => {},
  deleteCache: async () => {},
}));
vi.mock("$lib/server/queues/emailQueue", () => ({ default: { push: vi.fn() } }));
vi.mock("$lib/server/queues/eventRelayQueue", () => ({ nudge: async () => {} }));

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { InvalidateSiteDataCache } from "$lib/server/cache/siteDataCache";
import {
  CreateMaintenance,
  DeleteMaintenanceEvent,
  DeleteMaintenanceUpdate,
  EditMaintenanceUpdate,
  PostMaintenanceUpdate,
} from "$lib/server/controllers/maintenanceController";
import { AdminAddSubscriber } from "$lib/server/controllers/userSubscriptionsController";
import { outboxMailer } from "$lib/server/events/consumers/outboxMailer.testSupport";
import subscribersConsumer from "$lib/server/events/consumers/subscribers";
import { serializeAggregate } from "$lib/server/events/serializers/index";
import { resolveEventScopeSubject } from "$lib/server/events/scope";
import type { OutboxEvent } from "$lib/server/events/types";
import { seed as seedSiteData } from "../../../../seeds/site_data";
import { seed as seedTemplates } from "../../../../seeds/generate_template";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const mailer = outboxMailer(knex);
const FUTURE = Math.floor(Date.now() / 1000) + 30 * 86400;

let maintenanceId: number;
let eventId: number;

// CreateMaintenance emits its own "created" event; only the post's mail counts here.
const updateMails = async () =>
  (await mailer.drain()).filter(({ variables }) => String(variables.update_id).includes("_update_"));

const postedEvents = () => knex("event_outbox").where({ type: "maintenance.update_posted" }).orderBy("id");

const setMaintenanceGates = async (on: boolean) => {
  const key = "globalMaintenanceNotificationSettings";
  const row = await knex("site_data").where({ key }).first();
  const settings = JSON.parse(row.value);
  const event_types = Object.fromEntries(Object.keys(settings.event_types).map((gate) => [gate, on]));
  await knex("site_data")
    .where({ key })
    .update({ value: JSON.stringify({ ...settings, event_types }) });
  await InvalidateSiteDataCache();
};

beforeAll(async () => {
  enterOrg(DEFAULT_ORG_ID);
  await knex.migrate.latest({
    migrationSource: {
      getMigrations: async () => Object.keys(migrations).sort(),
      getMigrationName: (name: string) => name.slice("/migrations/".length),
      getMigration: async (name: string) => migrations[name],
    },
  });
  await knex("site_data").del();
  await seedSiteData(knex);
  await seedTemplates(knex);
  await AdminAddSubscriber("ops@example.com", false, true);
  await knex("monitors").insert({
    tag: "api",
    name: "Public API",
    status: "ACTIVE",
    is_hidden: "NO",
    monitor_type: "NONE",
    type_data: "{}",
    cron: "* * * * *",
  });
});

beforeEach(async () => {
  await knex("event_outbox").del();
  await knex("maintenance_updates").del();
  await knex("maintenances_events").del();
  await knex("maintenances").del();
  maintenanceId = (
    await CreateMaintenance({
      title: "Database upgrade",
      start_date_time: FUTURE,
      rrule: "FREQ=MINUTELY;COUNT=1",
      duration_seconds: 3600,
    })
  ).maintenance_id;
  eventId = (await knex("maintenances_events").where({ maintenance_id: maintenanceId }).first()).id;
  await mailer.skipExisting();
});

afterAll(async () => {
  await knex.destroy();
});

describe("PostMaintenanceUpdate", () => {
  it("stores the post with the occurrence's status and emits maintenance.update_posted", async () => {
    const update = await PostMaintenanceUpdate(maintenanceId, eventId, "  Replica is syncing.  ");

    expect(update).toMatchObject({
      maintenance_id: maintenanceId,
      maintenance_event_id: eventId,
      update_text: "Replica is syncing.",
      event_status: "SCHEDULED",
    });
    const [event] = await postedEvents();
    expect(event).toMatchObject({
      aggregate_type: "maintenance_update",
      aggregate_id: String(update.id),
      idempotency_key: `maintenance.update_posted:${update.id}`,
    });
    expect(JSON.parse(event.payload)).toMatchObject({
      maintenance_update_id: update.id,
      maintenance_event_id: eventId,
      maintenance_id: maintenanceId,
      update_text: "Replica is syncing.",
      event_status: "SCHEDULED",
    });
  });

  it("mails subscribers once, keyed on the post", async () => {
    const update = await PostMaintenanceUpdate(maintenanceId, eventId, "Replica is syncing.");
    const mails = await updateMails();
    expect(mails).toHaveLength(1);

    const { to, variables } = mails[0];
    expect(to).toBe("ops@example.com");
    expect(variables).toMatchObject({
      update_subject: "Maintenance Update: Database upgrade",
      update_id: `maintenance_${eventId}_update_${update.id}`,
      event_type: "maintenances",
    });
    expect(variables.update_text).toContain("Replica is syncing.");
    expect((await knex("event_outbox").where({ type: "maintenance.update_posted" }))[0]).toMatchObject({
      idempotency_key: `maintenance.update_posted:${update.id}`,
    });
  });

  it("refuses an event of another maintenance and an empty text", async () => {
    await expect(PostMaintenanceUpdate(maintenanceId + 1, eventId, "x")).rejects.toThrow(/does not exist/);
    await expect(PostMaintenanceUpdate(maintenanceId, eventId, "   ")).rejects.toThrow(/non-empty/);
    expect(await knex("maintenance_updates").count({ n: "*" })).toEqual([{ n: 0 }]);
    expect(await postedEvents()).toHaveLength(0);
  });
});

describe("maintenance.update_posted on the bus", () => {
  const outboxEvent = async (): Promise<OutboxEvent> => (await postedEvents())[0] as OutboxEvent;

  it("mails subscribers even with every maintenance gate off", async () => {
    await setMaintenanceGates(false);
    try {
      await PostMaintenanceUpdate(maintenanceId, eventId, "Replica is syncing.");
      const targets = await subscribersConsumer.targets(await outboxEvent());
      expect(targets).toHaveLength(1);
    } finally {
      await setMaintenanceGates(true);
    }
  });

  it("renders the text as posted after an edit", async () => {
    const update = await PostMaintenanceUpdate(maintenanceId, eventId, "Replica is syncing.");
    await EditMaintenanceUpdate(maintenanceId, eventId, update.id, "Replica synced.");

    const event = await outboxEvent();
    const [target] = await subscribersConsumer.targets(event);
    const result = await subscribersConsumer.deliver(event, target, { dryRun: true });

    expect(result.ok, String(result.error)).toBe(true);
    const job = JSON.parse(String(result.request_body));
    expect(job.variables).toMatchObject({
      update_subject: "Maintenance Update: Database upgrade",
      update_id: `maintenance_${eventId}_update_${update.id}`,
      event_type: "maintenances",
    });
    expect(job.variables.update_text).toContain("Replica is syncing.");
  });

  it("gives webhooks the post and scopes it to the window's monitors", async () => {
    await knex("maintenance_monitors").insert({
      maintenance_id: maintenanceId,
      monitor_tag: "api",
      monitor_impact: "MAINTENANCE",
    });
    const update = await PostMaintenanceUpdate(maintenanceId, eventId, "Replica is syncing.");

    expect(await serializeAggregate("maintenance_update", String(update.id))).toMatchObject({
      id: update.id,
      maintenance_event_id: eventId,
      update_text: "Replica is syncing.",
      event_status: "SCHEDULED",
    });
    expect(await resolveEventScopeSubject(await outboxEvent())).toEqual({ monitorTags: ["api"], pageSlugs: null });
  });
});

describe("editing and deleting a post", () => {
  it("is silent", async () => {
    const update = await PostMaintenanceUpdate(maintenanceId, eventId, "Replica is syncing.");
    const outboxBefore = (await knex("event_outbox").count({ n: "*" }))[0];

    const edited = await EditMaintenanceUpdate(maintenanceId, eventId, update.id, "Replica synced.");
    expect(edited.update_text).toBe("Replica synced.");
    await DeleteMaintenanceUpdate(maintenanceId, eventId, update.id);

    expect(await knex("maintenance_updates").where({ id: update.id })).toHaveLength(0);
    expect((await knex("event_outbox").count({ n: "*" }))[0]).toEqual(outboxBefore);
    expect(await updateMails()).toHaveLength(1);
  });

  it("refuses a post of another occurrence", async () => {
    const update = await PostMaintenanceUpdate(maintenanceId, eventId, "Replica is syncing.");
    await expect(EditMaintenanceUpdate(maintenanceId, eventId + 1, update.id, "x")).rejects.toThrow(/does not exist/);
    await expect(DeleteMaintenanceUpdate(maintenanceId, eventId + 1, update.id)).rejects.toThrow(/does not exist/);
  });

  it("goes with its occurrence", async () => {
    await PostMaintenanceUpdate(maintenanceId, eventId, "Replica is syncing.");
    await DeleteMaintenanceEvent(eventId);
    expect(await knex("maintenance_updates").where({ maintenance_event_id: eventId })).toHaveLength(0);
  });
});

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// KENER-158: a schedule edit moves the upcoming events in place, so links to them keep working.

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
vi.mock("$lib/server/controllers/generalTemplateController", () => ({
  GetGeneralEmailTemplateById: async () => ({ template_html_body: "", template_subject: "", template_text_body: "" }),
}));
vi.mock("$lib/server/queues/eventRelayQueue", () => ({ nudge: async () => {} }));

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { InvalidateSiteDataCache } from "$lib/server/cache/siteDataCache";
import {
  CreateMaintenance,
  CreateMaintenanceEventWithNotification,
  UpdateMaintenance,
  UpdateMaintenanceEvent,
  UpdateMaintenanceEventStatuses,
  rescheduledStatus,
} from "$lib/server/controllers/maintenanceController";
import { AdminAddSubscriber } from "$lib/server/controllers/userSubscriptionsController";
import { outboxMailer } from "$lib/server/events/consumers/outboxMailer.testSupport";
import { seed as seedSiteData } from "../../../../seeds/site_data";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const mailer = outboxMailer(knex);
const HOUR = 3600;
const DAY = 24 * HOUR;
const ONE_TIME = "FREQ=MINUTELY;COUNT=1";

const seconds = (iso: string) => Date.parse(iso) / 1000;
const setClock = (iso: string) => vi.setSystemTime(new Date(iso));
const eventRows = (id: number) => knex("maintenances_events").where({ maintenance_id: id }).orderBy("start_date_time");

const createMaintenance = async (start: number, rrule: string, duration = HOUR) =>
  (await CreateMaintenance({ title: "Patch window", start_date_time: start, rrule, duration_seconds: duration }))
    .maintenance_id;

const setCreatedGate = async (on: boolean) => {
  const key = "globalMaintenanceNotificationSettings";
  const row = await knex("site_data").where({ key }).first();
  const settings = JSON.parse(row.value);
  const value = JSON.stringify({ ...settings, event_types: { ...settings.event_types, created: on } });
  await knex("site_data").where({ key }).update({ value });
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
  await AdminAddSubscriber("reader@example.com", true, true);
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await knex("maintenances_events").del();
  await knex("maintenances").del();
  await mailer.skipExisting();
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await knex.destroy();
});

describe("UpdateMaintenance keeps the events it moves", () => {
  it("keeps the event id of a one-time maintenance whose start moves", async () => {
    setClock("2026-07-06T12:00:00Z");
    const id = await createMaintenance(seconds("2026-07-10T14:00:00Z"), ONE_TIME);
    const [before] = await eventRows(id);

    await UpdateMaintenance(id, { start_date_time: seconds("2026-07-11T14:00:00Z") });

    const after = await eventRows(id);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      id: before.id,
      start_date_time: seconds("2026-07-11T14:00:00Z"),
      end_date_time: seconds("2026-07-11T15:00:00Z"),
      status: "SCHEDULED",
    });
  });

  it("extends an ongoing one-time maintenance two days after it started", async () => {
    setClock("2026-07-06T12:00:00Z");
    const id = await createMaintenance(seconds("2026-07-06T14:00:00Z"), ONE_TIME, 3 * DAY);
    setClock("2026-07-08T15:00:00Z");
    await UpdateMaintenanceEventStatuses();
    const [before] = await eventRows(id);
    expect(before.status).toBe("ONGOING");

    await UpdateMaintenance(id, { duration_seconds: 4 * DAY });

    const after = await eventRows(id);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      id: before.id,
      end_date_time: seconds("2026-07-10T14:00:00Z"),
      status: "ONGOING",
    });
  });

  it("leaves a shortened ongoing maintenance for the scheduler to complete", async () => {
    setClock("2026-07-06T14:30:00Z");
    const id = await createMaintenance(seconds("2026-07-06T14:00:00Z"), ONE_TIME, 2 * HOUR);
    await UpdateMaintenanceEventStatuses();

    await UpdateMaintenance(id, { duration_seconds: 20 * 60 });
    expect((await eventRows(id))[0]).toMatchObject({
      status: "ONGOING",
      end_date_time: seconds("2026-07-06T14:20:00Z"),
    });

    setClock("2026-07-06T14:31:00Z");
    await UpdateMaintenanceEventStatuses();
    expect((await eventRows(id))[0].status).toBe("COMPLETED");
  });

  it("puts a READY event back to SCHEDULED when its start leaves the reminder buffer", async () => {
    setClock("2026-07-06T13:30:00Z");
    const id = await createMaintenance(seconds("2026-07-06T14:00:00Z"), ONE_TIME);
    const [before] = await eventRows(id);
    expect(before.status).toBe("READY");

    await UpdateMaintenance(id, { start_date_time: seconds("2026-07-07T14:00:00Z") });

    const [after] = await eventRows(id);
    expect(after).toMatchObject({ id: before.id, status: "SCHEDULED" });
    expect(after.transition_seq).toBeGreaterThan(before.transition_seq);
  });

  it("moves the upcoming events of a recurring maintenance and keeps their ids", async () => {
    setClock("2026-07-06T12:00:00Z");
    const id = await createMaintenance(seconds("2026-07-01T14:00:00Z"), "FREQ=DAILY");
    for (let day = 7; day <= 9; day++) {
      const start = seconds(`2026-07-0${day}T14:00:00Z`);
      await CreateMaintenanceEventWithNotification(id, start, start + HOUR, "Patch window", null);
    }
    const before = await eventRows(id);
    expect(before.map((event) => event.start_date_time)).toEqual(
      ["06", "07", "08", "09"].map((day) => seconds(`2026-07-${day}T14:00:00Z`)),
    );

    await UpdateMaintenance(id, { start_date_time: seconds("2026-07-01T16:00:00Z") });

    const after = await eventRows(id);
    expect(after.map((event) => event.id)).toEqual(before.map((event) => event.id));
    expect(after.map((event) => event.start_date_time)).toEqual(
      ["06", "07", "08", "09"].map((day) => seconds(`2026-07-${day}T16:00:00Z`)),
    );
  });

  it("drops the events a sparser rule has no room for instead of pushing them weeks ahead", async () => {
    setClock("2026-07-06T12:00:00Z");
    const id = await createMaintenance(seconds("2026-07-01T14:00:00Z"), "FREQ=DAILY");
    for (let day = 7; day <= 9; day++) {
      const start = seconds(`2026-07-0${day}T14:00:00Z`);
      await CreateMaintenanceEventWithNotification(id, start, start + HOUR, "Patch window", null);
    }
    const wednesday = (await eventRows(id)).find((event) => event.start_date_time === seconds("2026-07-08T14:00:00Z"));

    await UpdateMaintenance(id, { rrule: "FREQ=WEEKLY" });

    const after = await eventRows(id);
    expect(after.map((event) => event.start_date_time)).toEqual([seconds("2026-07-08T14:00:00Z")]);
    expect(after[0].id).toBe(wednesday?.id);
  });
});

describe("a moved event tells its subscribers it was rescheduled", () => {
  afterEach(async () => {
    await setCreatedGate(false);
  });

  it("sends Maintenance Rescheduled with a link to the same event", async () => {
    await setCreatedGate(true);
    setClock("2026-07-06T12:00:00Z");
    const id = await createMaintenance(seconds("2026-07-10T14:00:00Z"), ONE_TIME);
    const [event] = await eventRows(id);
    await mailer.skipExisting();

    await UpdateMaintenance(id, { start_date_time: seconds("2026-07-11T14:00:00Z") });

    const mails = await mailer.drain();
    expect(mails).toHaveLength(1);
    const { variables } = mails[0];
    expect(variables.update_subject).toBe("Maintenance Rescheduled: Patch window");
    expect(String(variables.cta_url)).toMatch(new RegExp(`maintenances/${event.id}$`));

    const outbox = await knex("event_outbox").where({ type: "maintenance.scheduled", aggregate_id: String(event.id) });
    const payloads = outbox.map((row) => JSON.parse(row.payload));
    expect(payloads).toContainEqual(
      expect.objectContaining({
        rescheduled: true,
        previous_start_date_time: seconds("2026-07-10T14:00:00Z"),
        start_date_time: seconds("2026-07-11T14:00:00Z"),
      }),
    );
  });

  it("writes nothing and sends nothing when the window does not move", async () => {
    await setCreatedGate(true);
    setClock("2026-07-06T12:00:00Z");
    const id = await createMaintenance(seconds("2026-07-01T14:00:00Z"), "FREQ=WEEKLY;BYDAY=FR");
    const before = await eventRows(id);
    await mailer.skipExisting();

    await UpdateMaintenance(id, { rrule: "FREQ=WEEKLY;BYDAY=FR;INTERVAL=1" });

    expect(await eventRows(id)).toEqual(before);
    expect(await mailer.drain()).toEqual([]);
  });
});

describe("UpdateMaintenanceEvent extends or shortens one occurrence", () => {
  afterEach(async () => {
    await setCreatedGate(false);
  });

  it("extends an ongoing occurrence of a recurring maintenance and tells subscribers", async () => {
    await setCreatedGate(true);
    setClock("2026-07-06T13:00:00Z");
    const id = await createMaintenance(seconds("2026-07-01T14:00:00Z"), "FREQ=DAILY");
    setClock("2026-07-06T14:30:00Z");
    await UpdateMaintenanceEventStatuses();
    const [before] = await eventRows(id);
    expect(before.status).toBe("ONGOING");
    await mailer.skipExisting();

    await UpdateMaintenanceEvent(before.id, { end_date_time: seconds("2026-07-06T15:30:00Z") });

    expect((await eventRows(id))[0]).toMatchObject({
      id: before.id,
      start_date_time: seconds("2026-07-06T14:00:00Z"),
      end_date_time: seconds("2026-07-06T15:30:00Z"),
      status: "ONGOING",
    });
    expect((await mailer.drain()).map(({ variables }) => variables.update_subject)).toEqual([
      "Maintenance Rescheduled: Patch window",
    ]);
  });

  it("takes only the window, so a status cannot skip its transition and notification", async () => {
    setClock("2026-07-06T12:00:00Z");
    const id = await createMaintenance(seconds("2026-07-10T14:00:00Z"), ONE_TIME);
    const [before] = await eventRows(id);

    await UpdateMaintenanceEvent(before.id, { status: "COMPLETED", end_date_time: seconds("2026-07-10T16:00:00Z") });

    expect((await eventRows(id))[0]).toMatchObject({
      status: "SCHEDULED",
      end_date_time: seconds("2026-07-10T16:00:00Z"),
    });
  });
});

describe("rescheduledStatus", () => {
  const now = 1_000_000;
  const buffer = HOUR;

  it.each([
    ["READY moved out of the buffer", "READY", now + 2 * HOUR, now + 3 * HOUR, "SCHEDULED"],
    ["READY moved within the buffer", "READY", now + HOUR / 2, now + HOUR, "READY"],
    ["ONGOING moved into the future", "ONGOING", now + HOUR / 2, now + HOUR, "SCHEDULED"],
    ["SCHEDULED moved to have started", "SCHEDULED", now - HOUR, now + HOUR, "SCHEDULED"],
    ["ONGOING moved to have ended", "ONGOING", now - 2 * HOUR, now - HOUR, "ONGOING"],
    ["SCHEDULED moved into the past", "SCHEDULED", now - 2 * HOUR, now - HOUR, "COMPLETED"],
    ["READY moved into the past", "READY", now - 2 * HOUR, now - HOUR, "COMPLETED"],
  ] as const)("%s", (_name, current, start, end, expected) => {
    expect(rescheduledStatus(current, start, end, now, buffer)).toBe(expected);
  });
});

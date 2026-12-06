import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// KENER-159: an alert can open an incident as a draft, which nothing public sees until it is published.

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
import GC from "$lib/global-constants";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import {
  AddIncidentComment,
  AddIncidentMonitor,
  CreateIncident,
  GetIncidentsDashboard,
  PublishIncident,
  UpdateCommentByID,
  UpdateIncident,
} from "$lib/server/controllers/incidentController";
import { GetIncidentById } from "$lib/server/controllers/dashboardController";
import { CreateMonitorAlertConfig } from "$lib/server/controllers/monitorAlertConfigController";
import { AdminAddSubscriber } from "$lib/server/controllers/userSubscriptionsController";
import { outboxMailer } from "$lib/server/events/consumers/outboxMailer.testSupport";
import { seed as seedSiteData } from "../../../../seeds/site_data";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const mailer = outboxMailer(knex);
const NOW = Math.floor(Date.now() / 1000);
const START = NOW - 600;

const events = (type: string) => knex("event_outbox").where({ type }).orderBy("id");
const isSuppressed = (row: { suppress: unknown }) => row.suppress === true || row.suppress === 1;

/** What an alert with "Create Incident: DRAFT" does, minus the queue around it. */
async function alertDraft(): Promise<number> {
  const { incident_id } = await CreateIncident({
    title: "Public API STATUS: DOWN",
    start_date_time: START,
    incident_source: "ALERT",
    status: GC.DRAFT,
  });
  await AddIncidentMonitor(incident_id, "api", "DOWN");
  await AddIncidentComment(incident_id, "Monitor is down", GC.INVESTIGATING, START);
  return incident_id;
}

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
  await knex("incident_comments").del();
  await knex("incident_monitors").del();
  await knex("incidents").del();
  await mailer.skipExisting();
});

afterAll(async () => {
  await knex.destroy();
});

describe("a draft incident", () => {
  it("is recorded on the bus but delivered to nobody, and mails nobody", async () => {
    await alertDraft();

    const [created] = await events("incident.created");
    const [comment] = await events("incident.comment_added");
    const [impact] = await events("incident.component_impact_changed");
    expect(isSuppressed(created)).toBe(true);
    expect(isSuppressed(comment)).toBe(true);
    expect(isSuppressed(impact)).toBe(true);
    expect(await mailer.drain()).toEqual([]);
  });

  it("is not on the status page and does not change any status", async () => {
    const id = await alertDraft();

    expect(await GetIncidentById(id)).toBeUndefined();
    expect(await db.getOngoingIncidentsForMonitorList(NOW, ["api"])).toEqual([]);
    expect(await db.geAllGlobalOngoingIncidents(NOW)).toEqual([]);
    expect(await db.getDeclaredIncidentImpacts(NOW, ["api"])).toEqual([]);
  });

  it("is on the dashboard's open list", async () => {
    const id = await alertDraft();

    const { incidents, total } = await GetIncidentsDashboard({ page: 1, limit: 10, filter: { status: GC.OPEN } });
    expect(total).toBe(1);
    expect(incidents).toMatchObject([{ id, status: GC.DRAFT }]);
  });

  it("is resolved and kept as a draft when the monitor recovers first", async () => {
    const id = await alertDraft();

    await AddIncidentComment(id, "Monitor is up again", GC.RESOLVED, NOW);

    const row = await db.getIncidentById(id);
    expect(row).toMatchObject({ status: GC.DRAFT, state: GC.RESOLVED, end_date_time: NOW });
    expect((await events("incident.resolved")).every(isSuppressed)).toBe(true);
    expect(await mailer.drain()).toEqual([]);
  });

  it("is not published by an edit, and a published incident cannot become a draft", async () => {
    const draft = await alertDraft();
    await UpdateIncident(draft, { title: "Checkout API down", status: GC.OPEN });
    expect(await db.getIncidentById(draft)).toMatchObject({ title: "Checkout API down", status: GC.DRAFT });

    const { incident_id: open } = await CreateIncident({ title: "Login errors", start_date_time: START });
    await UpdateIncident(open, { status: GC.DRAFT });
    expect((await db.getIncidentById(open))?.status).toBe(GC.OPEN);
  });
});

describe("PublishIncident", () => {
  it("makes the draft public, announces it once and mails the first update as edited", async () => {
    const id = await alertDraft();
    const [first] = await db.getActiveIncidentComments(id);
    await UpdateCommentByID(id, first.id, "Checkout is failing for some customers", GC.INVESTIGATING, START);

    await PublishIncident(id);

    expect((await db.getIncidentById(id))?.status).toBe(GC.OPEN);
    expect(await GetIncidentById(id)).toBeDefined();
    expect(await db.getOngoingIncidentsForMonitorList(NOW, ["api"])).toHaveLength(1);

    const delivered = async (type: string) => (await events(type)).filter((row) => !isSuppressed(row));
    expect(await delivered("incident.created")).toHaveLength(1);
    const [comment] = await delivered("incident.comment_added");
    expect(JSON.parse(comment.payload)).toMatchObject({
      comment_id: first.id,
      comment: "Checkout is failing for some customers",
    });

    const mails = await mailer.drain();
    expect(mails).toHaveLength(1);
    expect(String(mails[0].variables.update_text)).toContain("Checkout is failing for some customers");
  });

  it("refuses an incident that is not a draft", async () => {
    const id = await alertDraft();
    await PublishIncident(id);
    await expect(PublishIncident(id)).rejects.toThrow(/Only a draft/);
  });
});

describe("Create Incident on an alert", () => {
  it("accepts DRAFT and still refuses anything else", async () => {
    const base = { monitor_tags: ["api"], alert_for: "STATUS" as const, alert_value: "DOWN", failure_threshold: 3 };
    const config = await CreateMonitorAlertConfig({ ...base, success_threshold: 1, create_incident: "DRAFT" });
    expect(config.create_incident).toBe("DRAFT");

    await expect(
      CreateMonitorAlertConfig({ ...base, success_threshold: 1, create_incident: "MAYBE" as never }),
    ).rejects.toThrow(/Must be one of: YES, NO, DRAFT/);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// KENER-159: a draft incident is published through v5, and its postmortem waits for it.

// TEST_DATABASE_URL=postgresql://… or mysql://… runs this file on that engine instead of in-memory SQLite.
vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});
vi.mock("$lib/server/db/db", async () => {
  const { default: DbImpl } = await import("$lib/server/db/dbimpl");
  if (process.env.TEST_DATABASE_URL) {
    const { default: knexOb } = await import("../../../../../../../../knexfile");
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
vi.mock("$lib/server/queues/subscriberQueue", () => ({ default: { push: vi.fn() } }));
vi.mock("$lib/server/queues/eventRelayQueue", () => ({ nudge: async () => {} }));

import db from "$lib/server/db/db";
import GC from "$lib/global-constants";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { CreateIncident, PublishIncident } from "$lib/server/controllers/incidentController";
import { PublishPostmortem, SavePostmortem } from "$lib/server/incidents/postmortem";
import { seed as seedSiteData } from "../../../../../../../../seeds/site_data";
import { POST as publishV5 } from "./+server";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const START = Math.floor(Date.now() / 1000) - 600;

const isSuppressed = (row: { suppress: unknown }) => row.suppress === true || row.suppress === 1;
const delivered = async (type: string) =>
  (await knex("event_outbox").where({ type }).orderBy("id")).filter((row) => !isSuppressed(row));

async function incident(status: string): Promise<number> {
  const { incident_id } = await CreateIncident({ title: "Checkout down", start_date_time: START, status });
  return incident_id;
}

const v5 = (id: number) =>
  publishV5({
    params: { incident_id: String(id) },
    request: new Request(`http://localhost/api/v5/incidents/${id}/publish`, { method: "POST" }),
  } as never);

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
});

beforeEach(async () => {
  await knex("event_outbox").del();
  await knex("incident_postmortems").del();
  await knex("incidents").del();
});

afterAll(async () => {
  await knex.destroy();
});

describe("POST /api/v5/incidents/{incident_id}/publish", () => {
  it("publishes a draft and refuses it a second time", async () => {
    const id = await incident(GC.DRAFT);

    const first = await v5(id);
    expect(first.status).toBe(200);
    expect((await first.json()).incident).toMatchObject({ id, status: GC.OPEN });

    const second = await v5(id);
    expect(second.status).toBe(400);
    expect(await delivered("incident.created")).toHaveLength(1);
  });
});

describe("a draft's postmortem", () => {
  it("is not published before the incident is", async () => {
    const id = await incident(GC.DRAFT);
    await SavePostmortem(id, { summary: "A bad deploy" }, 0);

    await expect(PublishPostmortem(id, 0)).rejects.toThrow(/Publish the incident/);
    expect(await delivered("postmortem.published")).toHaveLength(0);

    await PublishIncident(id);
    await expect(PublishPostmortem(id, 0)).resolves.toMatchObject({ status: "PUBLISHED" });
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// KENER-165: the dashboard's incident list filters on the state it sends.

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
vi.mock("$lib/server/queues/subscriberQueue", () => ({ default: { push: vi.fn() } }));
vi.mock("$lib/server/queues/eventRelayQueue", () => ({ nudge: async () => {} }));

import db from "$lib/server/db/db";
import GC from "$lib/global-constants";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { CreateIncident, GetIncidentsDashboard } from "$lib/server/controllers/incidentController";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const START = Math.floor(Date.now() / 1000) - 3600;

const list = (state: string | undefined, limit = 10) =>
  GetIncidentsDashboard({ page: 1, limit, filter: { status: GC.OPEN, state } });
const titles = (incidents: unknown[]) => (incidents as Array<{ title: string }>).map((i) => i.title).sort();

beforeAll(async () => {
  enterOrg(DEFAULT_ORG_ID);
  await knex.migrate.latest({
    migrationSource: {
      getMigrations: async () => Object.keys(migrations).sort(),
      getMigrationName: (name: string) => name.slice("/migrations/".length),
      getMigration: async (name: string) => migrations[name],
    },
  });
});

beforeEach(async () => {
  await knex("incidents").del();
  for (const [title, state] of [
    ["Login errors", GC.INVESTIGATING],
    ["Slow checkout", GC.MONITORING],
    ["Old outage", GC.RESOLVED],
    ["Older outage", GC.RESOLVED],
  ]) {
    await CreateIncident({ title, start_date_time: START, state });
  }
});

afterAll(async () => {
  await knex.destroy();
});

describe("the dashboard incident list", () => {
  it("shows only incidents in the chosen state, and counts only those", async () => {
    const { incidents, total } = await list(GC.RESOLVED, 1);
    expect(titles(incidents)).toHaveLength(1);
    expect(total).toBe(2);
    expect(titles((await list(GC.RESOLVED)).incidents)).toEqual(["Old outage", "Older outage"]);
    expect(titles((await list(GC.MONITORING)).incidents)).toEqual(["Slow checkout"]);
  });

  it("shows every state when none is chosen, or one it does not know", async () => {
    for (const state of [undefined, "SOMETHING"]) {
      const { incidents, total } = await list(state);
      expect([state, incidents.length, total]).toEqual([state, 4, 4]);
    }
  });
});

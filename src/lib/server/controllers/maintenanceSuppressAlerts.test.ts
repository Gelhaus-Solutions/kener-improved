import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// D4: "Silence alerts" is stored as the form sent it, on create as on edit.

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
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import createAction from "$lib/server/manage/actions/maintenances/createMaintenance";
import updateAction from "$lib/server/manage/actions/maintenances/updateMaintenance";
import { seed as seedSiteData } from "../../../../seeds/site_data";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);

const create = async (extra: { suppress_alerts?: string }): Promise<number> => {
  const data = {
    title: "Patch window",
    start_date_time: Math.floor(Date.now() / 1000) + 3 * 24 * 3600,
    rrule: "FREQ=MINUTELY;COUNT=1",
    duration_seconds: 3600,
    ...extra,
  };
  return (await createAction.handler(data)).maintenance_id;
};
const stored = async (id: number) => (await db.getMaintenanceById(id))?.suppress_alerts;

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

afterAll(async () => {
  await knex.destroy();
});

describe("suppress_alerts through the manage actions", () => {
  it("stores NO on a new maintenance", async () => {
    expect(await stored(await create({ suppress_alerts: "NO" }))).toBe("NO");
  });

  it("stores YES on a new maintenance that says YES or nothing", async () => {
    expect(await stored(await create({ suppress_alerts: "YES" }))).toBe("YES");
    expect(await stored(await create({}))).toBe("YES");
  });

  it("changes it on edit, and an edit without it keeps it", async () => {
    const id = await create({});

    await updateAction.handler({ id, suppress_alerts: "NO" });
    expect(await stored(id)).toBe("NO");

    await updateAction.handler({ id, title: "Renamed" });
    expect(await stored(id)).toBe("NO");

    await updateAction.handler({ id, suppress_alerts: "YES" });
    expect(await stored(id)).toBe("YES");
  });
});

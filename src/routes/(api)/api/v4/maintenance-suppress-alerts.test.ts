import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";
import type { RequestEvent } from "@sveltejs/kit";

// D4: the v4 API stores `suppress_alerts` and returns it.

// TEST_DATABASE_URL=postgresql://… or mysql://… runs this file on that engine instead of in-memory SQLite.
vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});
vi.mock("$lib/server/db/db", async () => {
  const { default: DbImpl } = await import("$lib/server/db/dbimpl");
  if (process.env.TEST_DATABASE_URL) {
    const { default: knexOb } = await import("../../../../../knexfile");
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
import { seed as seedSiteData } from "../../../../../seeds/site_data";
import * as maintenances from "./maintenances/+server";
import * as maintenance from "./maintenances/[maintenance_id]/+server";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);

type Handler = (event: RequestEvent) => Response | Promise<Response>;
const send = async (handler: Handler, body?: unknown, id?: number) => {
  const response = await handler({
    request: new Request("http://localhost/api/v4", { method: "POST", body: JSON.stringify(body ?? null) }),
    url: new URL("http://localhost/api/v4/maintenances"),
    locals: id === undefined ? {} : { maintenance: await db.getMaintenanceById(id) },
    params: {},
  } as unknown as RequestEvent);
  return { status: response.status, body: await response.json() };
};

const newMaintenance = (extra: Record<string, unknown> = {}) => ({
  title: "Patch window",
  start_date_time: Math.floor(Date.now() / 1000) + 3 * 24 * 3600,
  rrule: "FREQ=MINUTELY;COUNT=1",
  duration_seconds: 3600,
  ...extra,
});
const create = async (extra: Record<string, unknown> = {}) => {
  const response = await send(maintenances.POST, newMaintenance(extra));
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.maintenance as { id: number; suppress_alerts: string };
};
const patch = async (id: number, body: Record<string, unknown>) => {
  const response = await send(maintenance.PATCH, body, id);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body.maintenance as { suppress_alerts: string };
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

describe("suppress_alerts in the v4 maintenance API", () => {
  it("stores and returns NO on create", async () => {
    const created = await create({ suppress_alerts: "NO" });

    expect(created.suppress_alerts).toBe("NO");
    expect(await stored(created.id)).toBe("NO");
  });

  it("defaults to YES", async () => {
    expect((await create()).suppress_alerts).toBe("YES");
  });

  it("changes it on PATCH, and a PATCH without it keeps it", async () => {
    const { id } = await create();

    expect((await patch(id, { suppress_alerts: "NO" })).suppress_alerts).toBe("NO");
    expect((await patch(id, { title: "Renamed" })).suppress_alerts).toBe("NO");
    expect((await patch(id, { suppress_alerts: "YES" })).suppress_alerts).toBe("YES");
    expect(await stored(id)).toBe("YES");
  });

  it("returns it on read", async () => {
    const { id } = await create({ suppress_alerts: "NO" });

    expect((await send(maintenance.GET, undefined, id)).body.maintenance.suppress_alerts).toBe("NO");
    const list = (await send(maintenances.GET)).body.maintenances as { id: number; suppress_alerts: string }[];
    expect(list.find((m) => m.id === id)?.suppress_alerts).toBe("NO");
  });

  it.each(["no", "", false, null])("refuses %j on create and PATCH", async (value) => {
    const { id } = await create({ suppress_alerts: "NO" });
    const before = (await db.getAllMaintenances()).length;

    const post = await send(maintenances.POST, newMaintenance({ suppress_alerts: value }));
    const edit = await send(maintenance.PATCH, { suppress_alerts: value }, id);

    for (const response of [post, edit]) {
      expect(response.status).toBe(400);
      expect(response.body.error.message).toContain("suppress_alerts");
    }
    expect(await db.getAllMaintenances()).toHaveLength(before);
    expect(await stored(id)).toBe("NO");
  });
});

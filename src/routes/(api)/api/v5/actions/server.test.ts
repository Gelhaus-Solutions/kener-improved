import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// KENER-72: the dashboard's actions, called with an API key, under the same permission check.

// TEST_DATABASE_URL=postgresql://… or mysql://… runs this file on that engine instead of in-memory SQLite.
vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});
vi.mock("$lib/server/db/db", async () => {
  const { default: DbImpl } = await import("$lib/server/db/dbimpl");
  if (process.env.TEST_DATABASE_URL) {
    const { default: knexOb } = await import("../../../../../../knexfile");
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
vi.mock("$lib/server/queues/alertingQueue", () => ({ default: { push: vi.fn() } }));
const { record } = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock("$lib/server/audit/writer.js", () => ({ record: (row: unknown) => record(row) }));

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { seed as seedSiteData } from "../../../../../../seeds/site_data";
import type { ApiKeyPrincipal } from "$lib/server/controllers/apiController";
import { POST } from "./[action]/+server";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const START = Math.floor(Date.now() / 1000) - 600;

const key = (scopes: string[]): ApiKeyPrincipal => ({ id: 7, name: "ci", scopes, orgId: null });

/** What `apiAuthHandle` hands the route: a resolved key in `locals`, or none. */
async function call(principal: ApiKeyPrincipal | undefined, action: string, body?: string) {
  const response = await POST({
    params: { action },
    request: new Request(`http://localhost/api/v5/actions/${action}`, { method: "POST", body }),
    locals: { requestId: "req-v5", apiKey: principal },
    getClientAddress: () => "127.0.0.1",
  } as never);
  return { status: response.status, body: await response.json() };
}

const incident = JSON.stringify({ title: "Checkout down", start_date_time: START });
const list = JSON.stringify({ page: 1, limit: 10, filter: { status: "ALL" } });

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
  record.mockClear();
  await knex("event_outbox").del();
  await knex("incidents").del();
});

afterAll(async () => {
  await knex.destroy();
});

describe("POST /api/v5/actions/{action}", () => {
  it("runs an action the key's scope covers", async () => {
    const { status, body } = await call(key(["incidents.write"]), "createIncident", incident);
    expect(status).toBe(200);
    expect(await knex("incidents").where({ id: body.incident_id }).first()).toMatchObject({ title: "Checkout down" });
  });

  it("attributes what it changed to the key", async () => {
    await call(key(["incidents.write"]), "createIncident", incident);
    const [event] = await knex("event_outbox").where({ type: "incident.created" });
    expect(event).toMatchObject({ actor_type: "api_key", actor_id: "7", actor_label: "ci" });
  });

  it("refuses an action the key's scope does not cover, and records the refusal", async () => {
    const { status, body } = await call(key(["incidents.read"]), "createIncident", incident);
    expect(status).toBe(403);
    expect(body.error.code).toBe("FORBIDDEN");
    expect(await knex("incidents").count({ n: "*" })).toEqual([{ n: 0 }]);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "createIncident",
        outcome: "denied",
        actor_type: "api_key",
        actor_id: "7",
        permission: "incidents.write",
      }),
    );
  });

  it("does not let a write scope stand in for the read", async () => {
    // As in the dashboard: `incidents.write` does not imply `incidents.read`.
    expect((await call(key(["incidents.write"]), "getIncidents", list)).status).toBe(403);
    expect((await call(key(["incidents.read"]), "getIncidents", list)).status).toBe(200);
  });

  it("lets a full-access key run every offered action", async () => {
    expect((await call(key(["*"]), "createIncident", incident)).status).toBe(200);
  });

  it("does not offer an action that needs a signed-in person", async () => {
    // `acknowledgeIncident` records who acknowledged; a key is nobody.
    const { status, body } = await call(key(["*"]), "acknowledgeIncident", JSON.stringify({ id: 1 }));
    expect(status).toBe(404);
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("does not offer an action nobody marked for keys", async () => {
    expect((await call(key(["*"]), "getUsers", "{}")).status).toBe(404);
  });

  it("answers an unknown action like an unoffered one", async () => {
    expect((await call(key(["*"]), "noSuchAction", "{}")).status).toBe(404);
  });

  it("takes an empty body as an empty payload", async () => {
    expect((await call(key(["monitors.read"]), "getMonitors")).status).toBe(200);
  });

  it("refuses a body that is not a JSON object", async () => {
    expect((await call(key(["*"]), "createIncident", "not json")).status).toBe(400);
    expect((await call(key(["*"]), "createIncident", "[1]")).status).toBe(400);
  });

  it("answers a failing action in the API's error shape", async () => {
    const { status, body } = await call(key(["incidents.write"]), "createIncident", "{}");
    expect(status).toBeGreaterThanOrEqual(400);
    expect(body.error).toEqual({ code: expect.any(String), message: expect.any(String) });
  });

  it("refuses a request that reached it without a key", async () => {
    expect((await call(undefined, "createIncident", incident)).status).toBe(401);
  });
});

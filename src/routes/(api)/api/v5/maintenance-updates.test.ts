import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";
import type { RequestEvent } from "@sveltejs/kit";

// KENER-160 over v5. v4 is frozen and has no update routes.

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
import { CreateMaintenance } from "$lib/server/controllers/maintenanceController";
import { seed as seedSiteData } from "../../../../../seeds/site_data";
import { seed as seedTemplates } from "../../../../../seeds/generate_template";
import * as updates from "./maintenances/[maintenance_id]/events/[event_id]/updates/+server";
import * as update from "./maintenances/[maintenance_id]/events/[event_id]/updates/[update_id]/+server";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const FUTURE = Math.floor(Date.now() / 1000) + 30 * 86400;

let maintenanceId: number;
let eventId: number;

const createMaintenance = async (title: string): Promise<{ maintenanceId: number; eventId: number }> => {
  const { maintenance_id } = await CreateMaintenance({
    title,
    start_date_time: FUTURE,
    rrule: "FREQ=MINUTELY;COUNT=1",
    duration_seconds: 3600,
  });
  const event = await knex("maintenances_events").where({ maintenance_id }).first();
  return { maintenanceId: maintenance_id, eventId: event.id };
};

const call = async (
  handler: (event: RequestEvent) => Promise<Response> | Response,
  params: Record<string, string>,
  body?: unknown,
  maintenance = maintenanceId,
): Promise<{ status: number; json: Record<string, unknown> }> => {
  const request = new Request("http://localhost/api/v5", {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const locals = { maintenance: await db.getMaintenanceById(maintenance) };
  const response = await handler({ locals, params, request } as unknown as RequestEvent);
  return { status: response.status, json: await response.json() };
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
});

beforeEach(async () => {
  await knex("maintenance_updates").del();
  await knex("maintenances_events").del();
  await knex("maintenances").del();
  ({ maintenanceId, eventId } = await createMaintenance("Database upgrade"));
});

afterAll(async () => {
  await knex.destroy();
});

describe("POST and GET …/events/{event_id}/updates", () => {
  it("posts with the occurrence's status and lists it", async () => {
    const posted = await call(updates.POST, { event_id: String(eventId) }, { update_text: "  On schedule.  " });
    expect(posted.status).toBe(201);
    expect(posted.json.update).toMatchObject({
      maintenance_id: maintenanceId,
      maintenance_event_id: eventId,
      update_text: "On schedule.",
      event_status: "SCHEDULED",
    });

    const listed = await call(updates.GET, { event_id: String(eventId) });
    expect(listed.status).toBe(200);
    expect(listed.json.updates).toEqual([posted.json.update]);
  });

  it("returns 400 for a body without text, an empty text and invalid JSON, and saves nothing", async () => {
    for (const body of [{}, { update_text: 5 }, { update_text: "   " }, "{"]) {
      const res = await call(updates.POST, { event_id: String(eventId) }, body);
      expect(res.status).toBe(400);
      expect(res.json).toMatchObject({ error: { code: "BAD_REQUEST" } });
    }
    expect(Number((await knex("maintenance_updates").count({ n: "*" }).first())?.n)).toBe(0);
  });

  it("returns 404 for an occurrence of another maintenance", async () => {
    const other = await createMaintenance("Network cutover");
    const res = await call(updates.POST, { event_id: String(other.eventId) }, { update_text: "Wrong window." });
    expect(res.status).toBe(404);
    expect(res.json).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});

describe("GET, PATCH and DELETE …/updates/{update_id}", () => {
  const post = async (text: string, event = eventId, maintenance = maintenanceId) =>
    (await call(updates.POST, { event_id: String(event) }, { update_text: text }, maintenance)).json.update as {
      id: number;
    };

  it("edits and deletes a post", async () => {
    const { id } = await post("Starting on time.");
    const params = { event_id: String(eventId), update_id: String(id) };

    const edited = await call(update.PATCH, params, { update_text: "Starting ten minutes late." });
    expect(edited.status).toBe(200);
    expect(edited.json.update).toMatchObject({ id, update_text: "Starting ten minutes late." });
    expect((await call(update.GET, params)).json.update).toEqual(edited.json.update);

    expect((await call(update.DELETE, params)).status).toBe(200);
    expect((await call(update.GET, params)).status).toBe(404);
  });

  it("returns 404 for a post of another occurrence", async () => {
    const other = await createMaintenance("Network cutover");
    const { id } = await post("Elsewhere.", other.eventId, other.maintenanceId);
    const params = { event_id: String(eventId), update_id: String(id) };

    expect((await call(update.GET, params)).status).toBe(404);
    expect((await call(update.PATCH, params, { update_text: "Hijacked." })).status).toBe(404);
    expect((await call(update.DELETE, params)).status).toBe(404);
    expect(await knex("maintenance_updates").where({ id }).first()).toMatchObject({ update_text: "Elsewhere." });
  });
});

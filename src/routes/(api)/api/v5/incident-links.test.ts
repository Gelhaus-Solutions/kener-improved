import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";
import type { RequestEvent } from "@sveltejs/kit";

// KENER-79 over v5. v4 is frozen and has no link routes.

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
vi.mock("$lib/server/queues/eventRelayQueue", () => ({ nudge: async () => {} }));

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import * as links from "./incidents/[incident_id]/links/+server";
import * as link from "./incidents/[incident_id]/links/[link_id]/+server";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const client = knex.client.config.client as string;

let incidentId: number;

const insertIncident = async (title: string): Promise<number> => {
  const values = {
    title,
    state: "INVESTIGATING",
    status: "OPEN",
    incident_type: "INCIDENT",
    is_global: "YES",
    start_date_time: Math.floor(Date.now() / 1000),
  };
  const [result]: (number | { id: number })[] =
    client === "mysql2" ? await knex("incidents").insert(values) : await knex("incidents").insert(values, ["id"]);
  return typeof result === "object" ? result.id : result;
};

const call = async (
  handler: (event: RequestEvent) => Promise<Response> | Response,
  params: Record<string, string> = {},
  body?: unknown,
  incident = incidentId,
): Promise<{ status: number; json: Record<string, unknown> }> => {
  const request = new Request("http://localhost/api/v5", {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const locals = { incident: await db.getIncidentById(incident) };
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
});

beforeEach(async () => {
  await knex("incident_links").del();
  await knex("incidents").del();
  incidentId = await insertIncident("Checkout down");
});

afterAll(async () => {
  await knex.destroy();
});

describe("/api/v5/incidents/{incident_id}/links", () => {
  it("adds an internal link by default and lists it", async () => {
    const added = await call(links.POST, {}, { label: "OPS-1", url: "https://tracker.example/OPS-1", kind: "TICKET" });
    expect(added.status).toBe(201);
    expect(added.json.link).toMatchObject({
      incident_id: incidentId,
      label: "OPS-1",
      kind: "TICKET",
      is_public: false,
    });

    const listed = await call(links.GET);
    expect(listed.status).toBe(200);
    expect(listed.json.links).toEqual([added.json.link]);
  });

  it("returns 400 for an invalid body and saves nothing", async () => {
    for (const body of ["{", "[]", { label: "OPS-1" }, { label: "OPS-1", url: "javascript:alert(1)" }]) {
      const res = await call(links.POST, {}, body);
      expect(res.status).toBe(400);
      expect(res.json).toMatchObject({ error: { code: "BAD_REQUEST" } });
    }
    expect(await knex("incident_links").select("id")).toEqual([]);
  });
});

describe("/api/v5/incidents/{incident_id}/links/{link_id}", () => {
  it("publishes and deletes a link", async () => {
    const { id } = (await call(links.POST, {}, { label: "Advisory", url: "https://vendor.example/a" })).json.link as {
      id: number;
    };

    const published = await call(link.PATCH, { link_id: String(id) }, { is_public: true });
    expect(published.status).toBe(200);
    expect(published.json.link).toMatchObject({ id, label: "Advisory", is_public: true });

    expect((await call(link.DELETE, { link_id: String(id) })).status).toBe(200);
    expect((await call(links.GET)).json.links).toEqual([]);
  });

  it("returns 404 for a link of another incident", async () => {
    const other = await insertIncident("Login errors");
    const { id } = (await call(links.POST, {}, { label: "Elsewhere", url: "https://example.com/e" }, other)).json
      .link as { id: number };

    const patched = await call(link.PATCH, { link_id: String(id) }, { label: "Hijacked" });
    expect(patched.status).toBe(404);
    expect(patched.json).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect((await call(link.DELETE, { link_id: String(id) })).status).toBe(404);
    expect((await call(links.GET, {}, undefined, other)).json.links).toMatchObject([{ label: "Elsewhere" }]);
  });
});

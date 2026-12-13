import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";
import type { RequestEvent } from "@sveltejs/kit";

// KENER-73 over v5.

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

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import * as providers from "./upstream-providers/+server";
import * as provider from "./upstream-providers/[provider_id]/+server";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);

const call = async (
  handler: (event: RequestEvent) => Promise<Response> | Response,
  params: Record<string, string> = {},
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> => {
  const request = new Request("http://localhost/api/v5", {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const response = await handler({ locals: {}, params, request } as unknown as RequestEvent);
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
  await knex("upstream_providers").del();
});

afterAll(async () => {
  await knex.destroy();
});

describe("/api/v5/upstream-providers", () => {
  it("adds, lists, edits and deletes a provider", async () => {
    const added = await call(providers.POST, {}, { name: "GitHub", feed_url: "https://www.githubstatus.com" });
    expect(added.status).toBe(201);
    expect(added.json.provider).toMatchObject({
      name: "GitHub",
      kind: "STATUSPAGE",
      is_active: true,
      open_incidents: [],
    });
    const { id } = added.json.provider as { id: number };

    expect((await call(providers.GET)).json.providers).toEqual([added.json.provider]);

    const paused = await call(provider.PATCH, { provider_id: String(id) }, { is_active: false });
    expect(paused.json.provider).toMatchObject({ id, is_active: false });

    expect((await call(provider.DELETE, { provider_id: String(id) })).status).toBe(200);
    expect((await call(providers.GET)).json.providers).toEqual([]);
  });

  it("returns 400 for a bad body and 404 for an unknown provider", async () => {
    for (const body of ["{", "[]", { name: "X", feed_url: "http://status.example.com" }]) {
      const res = await call(providers.POST, {}, body);
      expect(res.status).toBe(400);
      expect(res.json).toMatchObject({ error: { code: "BAD_REQUEST" } });
    }
    const missing = await call(provider.PATCH, { provider_id: "999" }, { name: "Y" });
    expect(missing.status).toBe(404);
    expect(missing.json).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect((await call(provider.DELETE, { provider_id: "999" })).status).toBe(404);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";
import type { RequestEvent } from "@sveltejs/kit";

// KENER-73 (J2): upstream incidents that overlap an incident.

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

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { resolvedPermission } from "$lib/server/manage/middleware/authorize";
import getIncidentUpstreamCorrelation from "$lib/server/manage/actions/upstream/getIncidentUpstreamCorrelation";
import { ActionError } from "$lib/server/manage/types";
import * as upstreamRoute from "../../../routes/(api)/api/v5/incidents/[incident_id]/upstream/+server";
import { CorrelateIncidentWithUpstream, LEAD_SECONDS } from "./correlate";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const client = knex.client.config.client as string;
const T0 = 1_800_000_000;

const insert = async (table: string, row: Record<string, unknown>): Promise<number> => {
  const [result]: (number | { id: number })[] =
    client === "mysql2" ? await knex(table).insert(row) : await knex(table).insert(row, ["id"]);
  return typeof result === "object" ? result.id : result;
};

let incidentId: number;
let providerId: number;

const upstream = (external_id: string, started_at: number, resolved_at: number | null) =>
  insert("upstream_incidents", {
    provider_id: providerId,
    external_id,
    name: `Upstream ${external_id}`,
    status: resolved_at === null ? "investigating" : "resolved",
    impact: "major",
    started_at,
    resolved_at,
  });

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
  await knex("upstream_incidents").del();
  await knex("upstream_providers").del();
  await knex("incidents").del();
  providerId = await insert("upstream_providers", { name: "Cloudflare", feed_url: "https://www.cloudflarestatus.com" });
  incidentId = await insert("incidents", {
    title: "API degraded",
    state: "RESOLVED",
    status: "OPEN",
    incident_type: "INCIDENT",
    is_global: "YES",
    start_date_time: T0,
    end_date_time: T0 + 3600,
  });
});

afterAll(async () => {
  await knex.destroy();
});

describe("CorrelateIncidentWithUpstream", () => {
  it("finds what overlaps the incident or began within the lead before it, and says how far ahead", async () => {
    await upstream("before-lead", T0 - LEAD_SECONDS - 600, T0 - LEAD_SECONDS - 1);
    await upstream("over-in-lead", T0 - 300, T0 - 60);
    await upstream("in-lead", T0 - 40, T0 + 600);
    await upstream("still-open", T0 + 1800, null);
    await upstream("after", T0 + 3601, T0 + 4000);

    const found = await CorrelateIncidentWithUpstream(incidentId, T0 + 7200);
    expect(found?.map((c) => [c.name, c.offset_seconds])).toEqual([
      ["Upstream over-in-lead", 300],
      ["Upstream in-lead", 40],
      ["Upstream still-open", -1800],
    ]);
    expect(found?.[1]).toMatchObject({ provider_name: "Cloudflare", resolved_at: T0 + 600 });
  });

  it("reads an open incident up to now, and answers null for an unknown incident", async () => {
    await knex("incidents").where({ id: incidentId }).update({ end_date_time: null });
    await upstream("later", T0 + 5000, null);
    expect(await CorrelateIncidentWithUpstream(incidentId, T0 + 4000)).toEqual([]);
    expect((await CorrelateIncidentWithUpstream(incidentId, T0 + 6000))?.map((c) => c.name)).toEqual([
      "Upstream later",
    ]);
    expect(await CorrelateIncidentWithUpstream(incidentId + 1000)).toBeNull();
  });

  it("is served by a dashboard action and a v5 route under incidents.read", async () => {
    await upstream("in-lead", T0 - 40, T0 + 600);
    expect(resolvedPermission("getIncidentUpstreamCorrelation", getIncidentUpstreamCorrelation)).toBe("incidents.read");
    expect(await getIncidentUpstreamCorrelation.handler({ incident_id: incidentId })).toHaveLength(1);
    const missing = await Promise.resolve(getIncidentUpstreamCorrelation.handler({ incident_id: 0 })).catch(
      (e: unknown) => e,
    );
    expect((missing as ActionError).status).toBe(404);

    const locals = { incident: await db.getIncidentById(incidentId) };
    const response = await upstreamRoute.GET({ locals } as unknown as RequestEvent);
    expect(((await response.json()) as { upstream: unknown[] }).upstream).toHaveLength(1);
  });
});

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// The default sources against the real schema, across orgs, as a scrape outside any request reads them.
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
vi.mock("$lib/server/redisConnector", () => ({
  redisConnection: () => ({ status: "reconnecting", ping: vi.fn() }),
  redisIOConnection: () => ({}),
}));

import db from "$lib/server/db/db";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { defaultMetricsSources as sources } from "./sources";
import { GetNowTimestampUTC } from "$lib/server/tool";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);

beforeAll(async () => {
  await knex.migrate.latest({
    migrationSource: {
      getMigrations: async () => Object.keys(migrations).sort(),
      getMigrationName: (name: string) => name.slice("/migrations/".length),
      getMigration: async (name: string) => migrations[name],
    },
  });
  const monitor = { monitor_type: "NONE", type_data: "{}", cron: "* * * * *" };
  await knex("monitors").insert([
    { tag: "metrics-api", name: "API", status: "ACTIVE", ...monitor },
    { tag: "metrics-new", name: "New", status: "ACTIVE", ...monitor },
    { tag: "metrics-off", name: "Off", status: "INACTIVE", ...monitor },
  ]);
  await knex("monitoring_data").insert({
    monitor_tag: "metrics-api",
    region_id: 0,
    timestamp: 1_800_000_000,
    status: "UP",
    latency: 12,
    type: "REALTIME",
  });
  await knex("probe_agents").insert({
    name: "fra-1",
    region_id: 0,
    token_hash: "x",
    status: "ACTIVE",
    connection_state: "DISCONNECTED",
    last_seen_at: 1_799_999_000,
    created_at: 1,
    updated_at: 1,
  });
});

afterAll(async () => {
  await knex.destroy();
});

describe("defaultMetricsSources", () => {
  it("reads every active monitor's newest sample, with no request context", async () => {
    const monitors = (await sources.monitors()).sort((a, b) => a.monitor_tag.localeCompare(b.monitor_tag));
    expect(monitors).toEqual([
      { org_id: 1, monitor_tag: "metrics-api", last_sample_at: 1_800_000_000 },
      { org_id: 1, monitor_tag: "metrics-new", last_sample_at: null },
    ]);
  });

  it("groups the last fifteen minutes of merged samples by monitor and status, and nothing older or regional", async () => {
    const now = GetNowTimestampUTC();
    const row = (timestamp: number, status: string, latency: number | null, region_id = 0) => ({
      monitor_tag: "metrics-new",
      region_id,
      timestamp,
      status,
      latency,
      type: "REALTIME",
    });
    await knex("monitoring_data").insert([
      row(now - 60, "UP", 10),
      row(now - 120, "UP", 30),
      row(now - 180, "DOWN", null),
      row(now - 240, "DOWN", 50, 2),
      row(now - 3600, "DOWN", 70),
    ]);
    try {
      const stats = (await sources.samples()).filter((s) => s.monitor_tag === "metrics-new");
      expect(stats.sort((a, b) => a.status.localeCompare(b.status))).toEqual([
        {
          org_id: 1,
          monitor_tag: "metrics-new",
          status: "DOWN",
          samples: 1,
          timed: 0,
          latency_sum: 0,
          latency_max: null,
        },
        { org_id: 1, monitor_tag: "metrics-new", status: "UP", samples: 2, timed: 2, latency_sum: 40, latency_max: 30 },
      ]);
    } finally {
      await knex("monitoring_data").where({ monitor_tag: "metrics-new" }).del();
    }
  });

  it("reads the probe agents", async () => {
    expect(await sources.probeAgents()).toEqual([
      { org_id: 1, name: "fra-1", region_id: 0, status: "ACTIVE", last_seen_at: 1_799_999_000 },
    ]);
  });

  it("reads the rollup state and the dirty backlog", async () => {
    const rollups = await sources.rollups();
    expect(rollups.dirtyHours).toBe(0);
    expect(Array.isArray(rollups.states)).toBe(true);
  });

  it("reads the delivery counts", async () => {
    expect(await sources.deliveries()).toEqual([]);
  });

  it("asks nothing of a Redis that is not ready", async () => {
    expect(await sources.dependencies()).toEqual({ database: true, redis: false });
    await expect(sources.queues()).rejects.toThrow(/redis is not ready/);
  });

  it("reports the database pool", () => {
    expect(sources.pools()).toEqual([expect.objectContaining({ pool: "web", max: 1 })]);
  });
});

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
  const agent = { region_id: 0, status: "ACTIVE", connection_state: "DISCONNECTED", created_at: 1, updated_at: 1 };
  await knex("probe_agents").insert({ name: "fra-1", token_hash: "x", last_seen_at: 1_799_999_000, ...agent });
  await knex("probe_agents").insert({
    name: "weur",
    token_hash: "y",
    transport: "FLEET",
    fleet_hint: "weur",
    last_seen_at: 1_799_990_000,
    ...agent,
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

  it("reads the probe agents, a fleet region apart from a daemon", async () => {
    expect(await sources.probeAgents()).toEqual([
      { org_id: 1, name: "fra-1", region_id: 0, transport: "WS", status: "ACTIVE", last_seen_at: 1_799_999_000 },
      { org_id: 1, name: "weur", region_id: 0, transport: "FLEET", status: "ACTIVE", last_seen_at: 1_799_990_000 },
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

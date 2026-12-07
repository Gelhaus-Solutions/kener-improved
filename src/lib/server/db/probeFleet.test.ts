import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Knex from "knex";
import type { Knex as KnexType } from "knex";

// A probe agent can be a fleet region, and an org keeps one Worker's URL and key.

const migrations = import.meta.glob<KnexType.Migration>("/migrations/*.ts", { eager: true });
const MIGRATION = "/migrations/20261206140000_add_probe_fleet.ts";
const BEFORE = Object.keys(migrations)
  .filter((name) => name < MIGRATION)
  .sort();

describe("20261206140000_add_probe_fleet", () => {
  let knex: KnexType;

  beforeAll(async () => {
    knex = Knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
    for (const name of BEFORE) await migrations[name].up(knex);
    await knex("probe_agents").insert({
      org_id: 1,
      name: "daemon",
      region_id: 3,
      token_hash: "h",
      status: "ACTIVE",
      connection_state: "DISCONNECTED",
      created_at: 1,
      updated_at: 1,
    });
    await migrations[MIGRATION].up(knex);
  });

  afterAll(async () => {
    await knex.destroy();
  });

  it("leaves every existing agent a daemon with no location hint", async () => {
    const row = await knex("probe_agents").first();
    expect(row.transport).toBe("WS");
    expect(row.fleet_hint).toBeNull();
  });

  it("holds one Worker per org", async () => {
    const row = { url: "https://a.example", secret_encrypted: "v1.x", created_at: 1, updated_at: 1 };
    await knex("probe_fleet_config").insert({ ...row, org_id: 1 });
    await knex("probe_fleet_config").insert({ ...row, org_id: 2 });
    await expect(knex("probe_fleet_config").insert({ ...row, org_id: 1 })).rejects.toThrow();
  });

  it("can run twice and be undone", async () => {
    await migrations[MIGRATION].up!(knex);
    await migrations[MIGRATION].down!(knex);
    expect(await knex.schema.hasTable("probe_fleet_config")).toBe(false);
    expect(await knex.schema.hasColumn("probe_agents", "transport")).toBe(false);
    expect(await knex.schema.hasColumn("probe_agents", "fleet_hint")).toBe(false);
  });
});

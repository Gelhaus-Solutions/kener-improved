import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Knex from "knex";
import type { Knex as KnexType } from "knex";

// Z12: the v1 monitor_alerts table goes, archived first, and the auto-created badge reads monitor_alerts_v2.

vi.mock("$lib/server/db/db", async () => {
  const { default: DbImpl } = await import("$lib/server/db/dbimpl");
  return {
    default: new DbImpl({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true }),
  };
});
vi.mock("$lib/server/cache/cache", () => ({
  getCache: async (_key: string, fetcher?: () => unknown) => (fetcher ? await fetcher() : null),
  setCache: async () => {},
  deleteCache: async () => {},
}));

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { GetIncidentsDashboard } from "$lib/server/controllers/incidentController";

const migrations = import.meta.glob<KnexType.Migration>("/migrations/*.ts", { eager: true });
const MIGRATION = "/migrations/20261201120000_drop_v1_monitor_alerts.ts";

describe("20261201120000_drop_v1_monitor_alerts", () => {
  let knex: KnexType;

  beforeAll(async () => {
    knex = Knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
    await migrations["/migrations/20250111153517_init.ts"].up(knex);
  });

  afterAll(async () => {
    await knex.destroy();
  });

  it("archives the rows, then drops the table", async () => {
    await knex("monitor_alerts").insert([
      { monitor_tag: "api", monitor_status: "DOWN", alert_status: "TRIGGERED", health_checks: 3, incident_number: 7 },
      { monitor_tag: "web", monitor_status: "DOWN", alert_status: "RESOLVED", health_checks: 1, incident_number: 0 },
    ]);

    await migrations[MIGRATION].up(knex);

    expect(await knex.schema.hasTable("monitor_alerts")).toBe(false);
    const archived = (await knex("monitor_alerts_archive_v1").orderBy("id")).map((row) => JSON.parse(row.row_json));
    expect(archived).toMatchObject([
      { monitor_tag: "api", incident_number: 7 },
      { monitor_tag: "web", alert_status: "RESOLVED" },
    ]);
  });

  it("puts the empty table back on the way down, and drops an empty one without an archive", async () => {
    await migrations[MIGRATION].down!(knex);
    expect(await knex.schema.hasTable("monitor_alerts")).toBe(true);
    await knex.schema.dropTable("monitor_alerts_archive_v1");

    await migrations[MIGRATION].up(knex);

    expect(await knex.schema.hasTable("monitor_alerts")).toBe(false);
    expect(await knex.schema.hasTable("monitor_alerts_archive_v1")).toBe(false);
  });
});

describe("the auto-created badge", () => {
  const knex = defaultOrgKnex((db as unknown as { knex: KnexType }).knex);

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

  afterAll(async () => {
    await knex.destroy();
  });

  it("marks the incident an alert opened, and not the one a person wrote", async () => {
    const incident = {
      start_date_time: 1_800_000_000,
      status: "OPEN",
      state: "INVESTIGATING",
      incident_type: "INCIDENT",
    };
    const [byAlert] = await knex("incidents")
      .insert({ title: "Opened by an alert", ...incident })
      .returning("id");
    await knex("incidents").insert({ title: "Written by a person", ...incident });
    const configId = await db.insertMonitorAlertConfig({
      alert_for: "STATUS",
      alert_value: "DOWN",
      failure_threshold: 3,
      success_threshold: 1,
    });
    const alertedId = Number(typeof byAlert === "object" ? byAlert.id : byAlert);
    await db.insertMonitorAlertV2({ config_id: configId, incident_id: alertedId, alert_status: "TRIGGERED" });

    const { incidents } = await GetIncidentsDashboard({ page: 1, limit: 10, filter: { status: "ALL" } } as never);
    const badge = Object.fromEntries(
      (incidents as Array<{ title: string; isAutoCreated: boolean }>).map((i) => [i.title, i.isAutoCreated]),
    );

    expect(badge).toEqual({ "Opened by an alert": true, "Written by a person": false });
    expect(await knex.schema.hasTable("monitor_alerts")).toBe(false);
  });
});

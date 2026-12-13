import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// J4: what an incident reaches, for the responder.

vi.mock("$lib/server/db/db", async () => {
  const { default: DbImpl } = await import("$lib/server/db/dbimpl");
  return {
    default: new DbImpl({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true }),
  };
});

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { GetNowTimestampUTC } from "$lib/server/tool";
import { GetIncidentBlastRadius, UpstreamOf } from "./blastRadius";
import action from "../manage/actions/incidents/getIncidentBlastRadius";
import type { DependencyEdge } from "./rollup";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);

const edge = (child: string, parent: string, propagation = "WORST", relation = "DEPENDS_ON"): DependencyEdge => ({
  child_monitor_tag: child,
  parent_monitor_tag: parent,
  relation,
  propagation,
  weight: 1,
});

describe("UpstreamOf", () => {
  it("walks up from the roots, shortest path first, and stops at a cycle", () => {
    const reached = UpstreamOf([edge("a", "b"), edge("b", "c"), edge("c", "a"), edge("x", "y")], ["a"]);
    expect(Object.fromEntries(reached)).toEqual({
      a: { path: ["a"], propagates: true },
      b: { path: ["a", "b"], propagates: true },
      c: { path: ["a", "b", "c"], propagates: true },
    });
  });

  it("marks what is reached only through an edge that does not propagate", () => {
    const reached = UpstreamOf([edge("a", "b", "NONE"), edge("b", "c")], ["a"]);
    expect(reached.get("c")).toEqual({ path: ["a", "b", "c"], propagates: false });
  });

  it("prefers a propagating path to a recorded-only one of the same length", () => {
    const reached = UpstreamOf([edge("a", "b", "NONE"), edge("a", "c"), edge("b", "z"), edge("c", "z")], ["a"]);
    expect(reached.get("z")).toEqual({ path: ["a", "c", "z"], propagates: true });
  });
});

describe("GetIncidentBlastRadius", () => {
  let incidentId: number;

  beforeAll(async () => {
    enterOrg(DEFAULT_ORG_ID);
    await knex.migrate.latest({
      migrationSource: {
        getMigrations: async () => Object.keys(migrations).sort(),
        getMigrationName: (name: string) => name.slice("/migrations/".length),
        getMigration: async (name: string) => migrations[name],
      },
    });
    const monitor = { monitor_type: "NONE", type_data: "{}", cron: "* * * * *", status: "ACTIVE", is_hidden: "NO" };
    for (const [tag, name] of [
      ["db", "Database"],
      ["api", "API"],
      ["web", "Website"],
      ["reports", "Reports"],
      ["other", "Other"],
    ]) {
      await knex("monitors").insert({ tag, slug: tag, name, ...monitor });
    }
    await knex("component_dependencies").insert([
      { parent_monitor_tag: "api", child_monitor_tag: "db", relation: "DEPENDS_ON", propagation: "WORST", weight: 1 },
      { parent_monitor_tag: "web", child_monitor_tag: "api", relation: "CONTAINS", propagation: "WORST", weight: 1 },
      {
        parent_monitor_tag: "reports",
        child_monitor_tag: "db",
        relation: "DEPENDS_ON",
        propagation: "NONE",
        weight: 1,
      },
    ]);
    const pageIds: Record<string, number> = {};
    for (const [path, title, tag] of [
      ["home", "Home", "web"],
      ["internal", "Internal", "db"],
      ["marketing", "Marketing", "other"],
    ]) {
      const [id] = await knex("pages").insert({ page_path: path, page_title: title });
      pageIds[path] = id;
      await knex("pages_monitors").insert({ page_id: id, monitor_tag: tag });
    }
    await knex("regions").insert([
      { id: 2, code: "fra", name: "Frankfurt" },
      { id: 3, code: "ams", name: "Amsterdam" },
      { id: 4, code: "lon", name: "London" },
    ]);
    const now = GetNowTimestampUTC();
    await knex("monitoring_data").insert([
      { monitor_tag: "db", region_id: 2, timestamp: now - 60, status: "DOWN", latency: 0, type: "REALTIME" },
      { monitor_tag: "db", region_id: 3, timestamp: now - 60, status: "UP", latency: 9, type: "REALTIME" },
      { monitor_tag: "db", region_id: 4, timestamp: now - 3600, status: "DOWN", latency: 0, type: "REALTIME" },
    ]);
    [incidentId] = await knex("incidents").insert({ title: "Database down", start_date_time: now - 300 });
    await knex("incident_monitors").insert({ incident_id: incidentId, monitor_tag: "db", monitor_impact: "DOWN" });
  });

  afterAll(async () => {
    await knex.destroy();
  });

  it("names the components the incident reaches, the pages that show them, and the regions failing now", async () => {
    const radius = await GetIncidentBlastRadius(incidentId);

    expect(radius?.components).toEqual([
      { monitor_tag: "db", name: "Database", path: ["db"], propagates: true },
      { monitor_tag: "api", name: "API", path: ["db", "api"], propagates: true },
      { monitor_tag: "reports", name: "Reports", path: ["db", "reports"], propagates: false },
      { monitor_tag: "web", name: "Website", path: ["db", "api", "web"], propagates: true },
    ]);
    expect(radius?.pages.total).toBe(3);
    expect(radius?.pages.affected.map(({ page_path, monitor_tags }) => ({ page_path, monitor_tags }))).toEqual([
      { page_path: "home", monitor_tags: ["web"] },
      { page_path: "internal", monitor_tags: ["db"] },
    ]);
    expect(radius?.regions).toEqual([{ region_id: 2, code: "fra", name: "Frankfurt", failing: ["db"] }]);
  });

  it("answers the dashboard action, and 404 for an incident that does not exist", async () => {
    await expect(action.handler({ incident_id: incidentId } as never)).resolves.toMatchObject({
      pages: { total: 3 },
    });
    await expect(action.handler({ incident_id: 99999 } as never)).rejects.toMatchObject({ status: 404 });
    await expect(action.handler({} as never)).rejects.toMatchObject({ status: 400 });
  });
});

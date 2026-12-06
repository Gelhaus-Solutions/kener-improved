import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Knex from "knex";
import type { Knex as KnexType } from "knex";
import { FoldsRepository } from "./folds.js";
import { unscoped } from "./testSupport";

describe("FoldsRepository", () => {
  let db: KnexType;
  let repo: FoldsRepository;

  beforeEach(async () => {
    db = Knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });

    await db.schema.createTable("monitor_folds", (t) => {
      t.increments("id").primary();
      t.integer("org_id").nullable();
      t.string("parent_tag", 255).notNullable();
      t.text("previous_parent").notNullable();
      t.text("previous_members").notNullable();
      t.integer("expires_at").notNullable();
      t.unique(["parent_tag"]);
    });
    await db.schema.createTable("pages_monitors", (t) => {
      t.integer("page_id");
      t.string("monitor_tag");
    });
    await db.schema.createTable("incident_monitors", (t) => {
      t.integer("incident_id");
      t.string("monitor_tag");
    });
    await db.schema.createTable("maintenance_monitors", (t) => {
      t.integer("maintenance_id");
      t.string("monitor_tag");
    });
    await db.schema.createTable("sla_targets", (t) => {
      t.string("name");
      t.string("scope_type");
      t.string("scope_ref");
    });
    await db.schema.createTable("report_schedules", (t) => {
      t.string("name");
      t.string("scope_type");
      t.string("scope_ref");
    });
    await db.schema.createTable("webhook_endpoint_scopes", (t) => {
      t.integer("endpoint_id");
      t.string("scope_type");
      t.string("scope_value");
    });
    await db.schema.createTable("monitor_alerts_config_monitors", (t) => {
      t.integer("monitor_alerts_id");
      t.string("monitor_tag");
    });
    await db.schema.createTable("inbound_endpoints", (t) => {
      t.increments("id");
      t.string("default_monitor_tag");
      t.text("mapping_rules");
    });
    await db.schema.createTable("incident_templates", (t) => {
      t.increments("id");
      t.string("name");
      t.text("default_components");
    });
    await db.schema.createTable("component_dependencies", (t) => {
      t.string("parent_monitor_tag");
      t.string("child_monitor_tag");
    });

    repo = unscoped(new FoldsRepository(db));
  });

  afterEach(async () => {
    await db.destroy();
  });

  describe("the fold record", () => {
    const input = { parentTag: "shop", previousParent: { a: 1 }, previousMembers: [{ tag: "x" }], expiresAt: 100 };

    it("keeps what the unfold needs", async () => {
      await repo.addFold(input);
      const row = await repo.getFold("shop");
      expect(JSON.parse(row!.previous_parent)).toEqual({ a: 1 });
      expect(JSON.parse(row!.previous_members)).toEqual([{ tag: "x" }]);
      expect(row!.expires_at).toBe(100);
    });

    it("keeps one per parent", async () => {
      await repo.addFold(input);
      await expect(repo.addFold(input)).rejects.toThrow();
    });

    it("purges only the ones past their window", async () => {
      await repo.addFold(input);
      await repo.addFold({ ...input, parentTag: "later", expiresAt: 500 });

      expect(await repo.purgeExpiredFolds(200)).toBe(1);
      expect(await repo.getFold("shop")).toBeUndefined();
      expect(await repo.getFold("later")).toBeDefined();
    });

    it("removes one", async () => {
      await repo.addFold(input);
      expect(await repo.removeFold("shop")).toBe(1);
      expect(await repo.getFold("shop")).toBeUndefined();
    });
  });

  describe("the places that name a member", () => {
    it("finds each kind, only for the monitors asked about", async () => {
      await db("pages_monitors").insert([
        { page_id: 1, monitor_tag: "a" },
        { page_id: 1, monitor_tag: "other" },
      ]);
      await db("incident_monitors").insert({ incident_id: 7, monitor_tag: "a" });
      await db("maintenance_monitors").insert({ maintenance_id: 3, monitor_tag: "b" });
      await db("sla_targets").insert([
        { name: "99.9", scope_type: "MONITOR", scope_ref: "a" },
        { name: "page-slo", scope_type: "PAGE", scope_ref: "a" },
      ]);
      await db("report_schedules").insert({ name: "monthly", scope_type: "MONITOR", scope_ref: "b" });
      await db("webhook_endpoint_scopes").insert([
        { endpoint_id: 4, scope_type: "MONITOR", scope_value: "a" },
        { endpoint_id: 4, scope_type: "PAGE", scope_value: "a" },
      ]);
      await db("monitor_alerts_config_monitors").insert({ monitor_alerts_id: 9, monitor_tag: "a" });
      await db("inbound_endpoints").insert({ default_monitor_tag: "b" });

      const surfaces = await repo.getSurfacesForMonitors(["a", "b"], "shop");
      const kinds = surfaces.map((s) => `${s.kind}:${s.tag}:${s.ref}`).sort();

      expect(kinds).toEqual(
        [
          "page:a:1",
          "incident:a:7",
          "maintenance:b:3",
          // A PAGE-scoped target or scope that happens to share the text is not a monitor.
          "slo_target:a:99.9",
          "report_schedule:b:monthly",
          "webhook_scope:a:4",
          "alert_config:a:9",
          "inbound_endpoint:b:1",
        ].sort(),
      );
    });

    it("finds a member named by an inbound mapping rule, as the receiver reads the rules", async () => {
      await db("inbound_endpoints").insert([
        {
          default_monitor_tag: null,
          mapping_rules: JSON.stringify([
            { label: "region", equals: "eu", monitor_tag: "a" },
            { label: "region", equals: "us", monitor_tag: "other" },
            { label: "region", equals: "ap", monitor_tag: " b " },
          ]),
        },
        // Dropped by the receiver, so not a surface: no label, and not a list.
        { default_monitor_tag: null, mapping_rules: JSON.stringify([{ equals: "x", monitor_tag: "a" }]) },
        { default_monitor_tag: null, mapping_rules: "not json" },
        { default_monitor_tag: null, mapping_rules: null },
      ]);

      const surfaces = await repo.getSurfacesForMonitors(["a", "b"], "shop");

      expect(surfaces.map((s) => `${s.kind}:${s.tag}:${s.ref}`).sort()).toEqual([
        "inbound_rule:a:1 rule 1",
        "inbound_rule:b:1 rule 3",
      ]);
    });

    it("finds a member an incident template attaches, as applying the template reads it", async () => {
      await db("incident_templates").insert([
        {
          name: "Checkout down",
          default_components: JSON.stringify([
            { monitor_tag: "a", component_impact: "MAJOR_OUTAGE" },
            { monitor_tag: "other", component_impact: "MAJOR_OUTAGE" },
            { monitor_tag: " b ", component_impact: "not an impact" },
          ]),
        },
        { name: "No tag", default_components: JSON.stringify([{ component_impact: "MAJOR_OUTAGE" }]) },
        { name: "Broken", default_components: "not json" },
        { name: "Empty", default_components: null },
      ]);

      const surfaces = await repo.getSurfacesForMonitors(["a", "b"], "shop");

      expect(surfaces.map((s) => `${s.kind}:${s.tag}:${s.ref}`).sort()).toEqual([
        "incident_template:a:Checkout down",
        "incident_template:b:Checkout down",
      ]);
    });

    it("does not count the group containing its own members, but does count other dependencies", async () => {
      await db("component_dependencies").insert([
        { parent_monitor_tag: "shop", child_monitor_tag: "a" },
        { parent_monitor_tag: "payments", child_monitor_tag: "a" },
        { parent_monitor_tag: "b", child_monitor_tag: "cdn" },
      ]);

      const surfaces = await repo.getSurfacesForMonitors(["a", "b"], "shop");

      expect(surfaces.map((s) => `${s.tag}:${s.ref}`).sort()).toEqual(["a:payments", "b:cdn"]);
      expect(surfaces.every((s) => s.kind === "dependency")).toBe(true);
    });

    it("answers nothing for nothing", async () => {
      expect(await repo.getSurfacesForMonitors([], "shop")).toEqual([]);
    });
  });
});

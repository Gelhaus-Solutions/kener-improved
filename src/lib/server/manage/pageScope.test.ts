import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";
import type { RequestEvent } from "@sveltejs/kit";
import type { AnyActionDefinition } from "./types";

// KENER-69: a role limited to some status pages, enforced by the admin action pipeline.
// KENER-300: and what that means for the API keys such a role may create.
process.env.KENER_SECRET_KEY = "test-secret-for-page-scope";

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
vi.mock("$lib/server/queues/eventRelayQueue", () => ({ nudge: async () => {} }));

// The pipeline's other steps are not under test. The registry is replaced so the
// spec loads the actions it names rather than every action and its queues.
const definitions = new Map<string, AnyActionDefinition>();
const { LIMITED_PERMISSIONS } = vi.hoisted(() => ({
  LIMITED_PERMISSIONS: ["pages.write", "monitors.write", "incidents.write", "maintenances.write", "alerts.write"],
}));
vi.mock("./registry.js", () => ({ getActionDefinition: (action: string) => definitions.get(action) }));
vi.mock("./middleware/authenticate.js", () => ({
  authenticate: async () => ({
    user: { id: 1, email: "editor@example.com" },
    permissions: new Set([
      "slo.write",
      "triggers.write",
      "roles.assign_permissions",
      "api_keys.write",
      "monitors.read",
      ...LIMITED_PERMISSIONS,
    ]),
    session: { id: "s", active_org_id: 1 },
  }),
}));
vi.mock("./middleware/requireMfa.js", () => ({ requireMfaEnrolment: async () => {} }));
vi.mock("./middleware/rateLimit.js", () => ({ rateLimit: async () => {} }));
vi.mock("./middleware/audit.js", () => ({
  auditBefore: async () => null,
  auditDiff: async () => null,
  auditWrite: () => {},
  auditOutcomeOnly: () => {},
}));
vi.mock("./middleware/events.js", () => ({ emitActionEvent: async () => {} }));

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { ACTION_PERMISSION_MAP } from "$lib/allPerms";
import { ORG_ACTION_PERMISSION_MAP } from "$lib/orgPerms";
import { DeletePage } from "$lib/server/controllers/pagesController";
import { CreateRole, DeleteRole } from "$lib/server/controllers/userController";
import {
  GetRolePageScope,
  GetUserPageScope,
  PAGE_LIMITED_PERMISSIONS,
  SetRolePageScope,
} from "$lib/server/controllers/pageScopeController";
import { requirePageScope, type PageScopeContext } from "./middleware/requirePageScope";
import { runAction } from "./pipeline";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const actionFiles = import.meta.glob<{ default: AnyActionDefinition }>(["./actions/*/*.ts", "!./actions/*/*.test.ts"]);
const raw = (db as unknown as { knex: Knex }).knex;
const knex = defaultOrgKnex(raw);

async function call(action: string, data: Record<string, unknown>) {
  const response = await runAction({
    request: new Request("http://kener.test/manage/api", {
      method: "POST",
      body: JSON.stringify({ action, data }),
    }),
    locals: {},
    cookies: {},
    getClientAddress: () => "127.0.0.1",
  } as unknown as RequestEvent);
  return { status: response.status, body: await response.json() };
}

let pageA: number;
let pageB: number;
let domainB: number;

async function addPage(path: string, orgId = DEFAULT_ORG_ID): Promise<number> {
  const [id] = await knex("pages").insert({ org_id: orgId, page_path: path, page_title: path, page_header: path });
  return id;
}

async function addRole(id: string, permissions: string[], extra: { readonly?: number; status?: string } = {}) {
  await knex("roles").insert({ id, role_name: id, readonly: 0, status: "ACTIVE", ...extra });
  for (const permission of permissions) {
    await knex("roles_permissions").insert({ roles_id: id, permissions_id: permission, status: "ACTIVE" });
  }
}

const giveUser = (roleId: string) => knex("users_roles").insert({ roles_id: roleId, users_id: 1 });
const titleOf = async (id: number) => (await knex("pages").where({ id }).first()).page_title;

beforeAll(async () => {
  const names = Object.keys(migrations).sort();
  await raw.migrate.latest({
    migrationSource: {
      getMigrations: async () => names,
      getMigrationName: (name: string) => name,
      getMigration: async (name: string) => migrations[name],
    },
  });
  for (const file of Object.values(actionFiles)) {
    // A shared helper in an action folder has no default export.
    const definition = (await file()).default;
    if (definition) definitions.set(definition.action, definition);
  }
  await knex("users").insert({ id: 1, email: "editor@example.com", name: "Editor", password_hash: "x" });
  await raw("org_members").insert({ org_id: DEFAULT_ORG_ID, user_id: 1 });
  for (const id of ["pages.read", "slo.write", "triggers.write", ...LIMITED_PERMISSIONS]) {
    await raw("permissions").insert({ id, permission_name: id }).onConflict("id").ignore();
  }
}, 60_000);

afterAll(async () => {
  await raw.destroy();
});

beforeEach(async () => {
  enterOrg(DEFAULT_ORG_ID);
  for (const table of [
    "api_keys",
    "role_page_scope",
    "users_roles",
    "roles_permissions",
    "roles",
    "sla_targets",
    "page_domains",
    "monitor_alerts_v2",
    "monitor_alerts_config_monitors",
    "monitor_alerts_config",
    "maintenances_events",
    "maintenance_monitors",
    "maintenances",
    "incident_comments",
    "incident_monitors",
    "incidents",
    "component_dependencies",
    "pages_monitors",
    "monitors",
  ]) {
    await raw(table).delete();
  }
  await raw("pages").delete();
  pageA = await addPage("team-a");
  pageB = await addPage("team-b");
  [domainB] = await knex("page_domains").insert({ page_id: pageB, hostname: "b.example.com", status: "PENDING" });
  await addRole("team_a", ["slo.write", "triggers.write", ...LIMITED_PERMISSIONS]);
  await giveUser("team_a");
});

describe("a role limited to a page", () => {
  beforeEach(async () => {
    await SetRolePageScope("team_a", [pageA]);
  });

  it("writes that page and not another", async () => {
    expect((await call("updatePage", { id: pageA, page_title: "mine" })).status).toBe(200);
    expect((await call("updatePage", { id: pageB, page_title: "theirs" })).status).toBe(403);
    expect(await titleOf(pageA)).toBe("mine");
    expect(await titleOf(pageB)).toBe("team-b");
  });

  it.each([
    ["deletePage", () => ({ id: pageB })],
    ["addMonitorToPage", () => ({ page_id: pageB, monitor_tag: "api" })],
    ["removeMonitorFromPage", () => ({ page_id: pageB, monitor_tag: "api" })],
    ["reorderPageMonitors", () => ({ page_id: pageB, monitor_tags: [] })],
    ["savePageDomain", () => ({ page_id: pageB, hostname: "new.example.com" })],
    // The domain decides the page, whatever the payload claims.
    ["savePageDomain", () => ({ id: domainB, page_id: pageA, status: "ACTIVE" })],
    ["deletePageDomain", () => ({ id: domainB })],
    ["setPrimaryPageDomain", () => ({ id: domainB })],
    ["createPage", () => ({ page_path: "new", page_title: "New", page_header: "New" })],
  ])("is refused %s elsewhere", async (action, payload) => {
    expect((await call(action, payload())).status).toBe(403);
    expect(await knex("pages").where({ id: pageB })).toHaveLength(1);
    expect(await knex("page_domains").where({ id: domainB, status: "PENDING" })).toHaveLength(1);
    expect(await knex("pages")).toHaveLength(2);
  });

  it("is refused a page reference the handler could read differently", async () => {
    for (const id of [[pageB], `0x${pageB}`, `${pageA} `, null, undefined]) {
      expect((await call("updatePage", { id, page_title: "x" })).status).toBe(403);
    }
  });

  it("keeps its limit when its only page is deleted", async () => {
    await DeletePage(pageA);
    expect(await GetRolePageScope("team_a")).toEqual({ restricted: true, page_ids: [] });
    expect((await call("updatePage", { id: pageB, page_title: "x" })).status).toBe(403);
  });

  it("does not pick up a later page that is given the deleted one's id", async () => {
    await DeletePage(pageA);
    await knex("pages").insert({ id: pageA, page_path: "reused", page_title: "reused", page_header: "reused" });
    expect((await call("updatePage", { id: pageA, page_title: "x" })).status).toBe(403);
  });

  it("is copied when the role is duplicated", async () => {
    await CreateRole({ role_id: "team_a-copy", name: "Copy", clone_from: "team_a" });
    expect(await GetRolePageScope("team_a-copy")).toEqual({ restricted: true, page_ids: [pageA] });
    await CreateRole({ role_id: "fresh", name: "Fresh" });
    expect(await GetRolePageScope("fresh")).toEqual({ restricted: false, page_ids: [] });
  });

  it("is lifted by an unlimited role that grants the same permission", async () => {
    await addRole("everything", ["pages.write"]);
    await giveUser("everything");
    expect((await call("updatePage", { id: pageB, page_title: "x" })).status).toBe(200);
    // Per permission: that role does not grant slo.write.
    expect(await GetUserPageScope(1, "slo.write")).toEqual(new Set([pageA]));
  });

  it("is not lifted by a role without the permission, or by an inactive one", async () => {
    await addRole("reader", ["pages.read"]);
    await giveUser("reader");
    await addRole("retired", ["pages.write"], { status: "INACTIVE" });
    await giveUser("retired");
    expect((await call("updatePage", { id: pageB, page_title: "x" })).status).toBe(403);
  });

  it("adds up the pages of its limited roles", async () => {
    await addRole("team_b", ["pages.write"]);
    await giveUser("team_b");
    await SetRolePageScope("team_b", [pageB]);
    expect(await GetUserPageScope(1, "pages.write")).toEqual(new Set([pageA, pageB]));
  });

  it("is refused a page SLO on another page, including moving one off it", async () => {
    const slo = (scope_type: string, scope_ref: string, extra = {}) => ({
      name: "Uptime",
      scope_type,
      scope_ref,
      objective_percent: 99,
      window_days: 30,
      ...extra,
    });
    expect((await call("saveSlaTarget", slo("PAGE", String(pageB)))).status).toBe(403);
    const own = await call("saveSlaTarget", slo("PAGE", String(pageA)));
    expect(own.status).toBe(200);

    await knex("sla_targets")
      .where({ id: own.body.id })
      .update({ scope_ref: String(pageB) });
    expect((await call("saveSlaTarget", slo("PAGE", String(pageA), { id: own.body.id }))).status).toBe(403);
    expect((await call("deleteSlaTarget", { id: own.body.id })).status).toBe(403);
  });
});

describe("setting the limit", () => {
  it("leaves an unlimited role as it was", async () => {
    expect(await GetRolePageScope("team_a")).toEqual({ restricted: false, page_ids: [] });
    expect((await call("updatePage", { id: pageB, page_title: "x" })).status).toBe(200);
  });

  it("is lifted by an empty list, and never by a missing one", async () => {
    expect((await call("setRolePageScope", { role_id: "team_a", page_ids: [pageA] })).body).toEqual({
      restricted: true,
      page_ids: [pageA],
    });
    expect((await call("setRolePageScope", { role_id: "team_a" })).status).toBe(400);
    expect((await call("updatePage", { id: pageB, page_title: "x" })).status).toBe(403);
    await call("setRolePageScope", { role_id: "team_a", page_ids: [] });
    expect((await call("updatePage", { id: pageB, page_title: "x" })).status).toBe(200);
  });

  it("refuses a readonly role", async () => {
    await addRole("admin", ["pages.write"], { readonly: 1 });
    await expect(SetRolePageScope("admin", [pageA])).rejects.toThrow(/readonly/i);
  });

  it("refuses a page that is not this org's", async () => {
    await raw("orgs").insert({ id: 2, slug: "other", name: "Other", tag_prefix: "o2" }).onConflict("id").ignore();
    const foreign = await addPage("foreign", 2);
    await expect(SetRolePageScope("team_a", [foreign])).rejects.toThrow(/unknown page/i);
    expect(await GetRolePageScope("team_a")).toEqual({ restricted: false, page_ids: [] });
  });

  it("goes with its role, so a new role of that id starts unlimited", async () => {
    await SetRolePageScope("team_a", [pageA]);
    await DeleteRole("team_a", { action: "remove" });
    expect(await raw("role_page_scope")).toEqual([]);
  });
});

/** A monitor on the given pages. */
async function addMonitor(tag: string, pages: number[], monitorType = "NONE", typeData: unknown = {}) {
  const [id] = await knex("monitors").insert({
    tag,
    name: tag,
    monitor_type: monitorType,
    type_data: JSON.stringify(typeData),
    status: "ACTIVE",
  });
  for (const page_id of pages) await knex("pages_monitors").insert({ page_id, monitor_tag: tag });
  return id;
}

async function addIncident(tags: string[], is_global = "NO") {
  const [id] = await knex("incidents").insert({
    title: "Outage",
    start_date_time: 1_700_000_000,
    status: "OPEN",
    state: "INVESTIGATING",
    is_global,
  });
  for (const monitor_tag of tags) await knex("incident_monitors").insert({ incident_id: id, monitor_tag });
  return id;
}

async function addMaintenance(tags: string[], is_global = "NO") {
  const [id] = await knex("maintenances").insert({
    title: "Work",
    start_date_time: 1_900_000_000,
    rrule: "FREQ=MINUTELY;COUNT=1",
    duration_seconds: 600,
    status: "ACTIVE",
    is_global,
  });
  for (const monitor_tag of tags) await knex("maintenance_monitors").insert({ maintenance_id: id, monitor_tag });
  return id;
}

async function addAlertConfig(tags: string[], alert_for = "STATUS") {
  const [id] = await knex("monitor_alerts_config").insert({
    alert_for,
    alert_value: "DOWN",
    failure_threshold: 1,
    success_threshold: 1,
    create_incident: "NO",
    is_active: "YES",
    severity: "WARNING",
  });
  for (const monitor_tag of tags) {
    await knex("monitor_alerts_config_monitors").insert({ monitor_alerts_id: id, monitor_tag });
  }
  return id;
}

const status = async (action: string, data: Record<string, unknown>) => (await call(action, data)).status;

describe("monitors under a page limit", () => {
  const categorise = (tag: string) => status("setMonitorCategory", { tag, category: "Core" });

  beforeEach(async () => {
    await SetRolePageScope("team_a", [pageA]);
    await addMonitor("mine", [pageA]);
    await addMonitor("theirs", [pageB]);
    await addMonitor("shared", [pageA, pageB]);
    await addMonitor("unplaced", []);
  });

  it("writes only a monitor whose every page it covers", async () => {
    expect(await categorise("mine")).toBe(200);
    for (const tag of ["theirs", "shared", "unplaced", "nothing"]) expect(await categorise(tag)).toBe(403);
    expect((await knex("monitors").whereNotNull("category_name")).map((m) => m.tag)).toEqual(["mine"]);
  });

  it("counts the pages of a group computed from the monitor", async () => {
    await addMonitor("group", [pageB], "GROUP", { monitors: [{ tag: "mine" }] });
    expect(await categorise("mine")).toBe(403);
  });

  it("counts the pages of a component that rolls the monitor up, however far", async () => {
    await addMonitor("middle", []);
    await knex("component_dependencies").insert([
      { parent_monitor_tag: "middle", child_monitor_tag: "mine", relation: "CONTAINS", propagation: "WORST" },
      { parent_monitor_tag: "theirs", child_monitor_tag: "middle", relation: "CONTAINS", propagation: "WORST" },
    ]);
    expect(await categorise("mine")).toBe(403);
    await knex("component_dependencies").update({ propagation: "NONE" });
    expect(await categorise("mine")).toBe(200);
  });

  it("is refused data deletion without a monitor, and over another's", async () => {
    expect(await status("deleteMonitorData", {})).toBe(403);
    expect(await status("deleteMonitorData", { tag: "" })).toBe(403);
    expect(await status("deleteMonitorData", { tag: "theirs" })).toBe(403);
    expect(await status("deleteMonitor", { tag: "unplaced" })).toBe(403);
  });

  it("is refused creating, cloning or renaming a monitor", async () => {
    const mine = (await knex("monitors").where({ tag: "mine" }).first()).id;
    expect(await status("storeMonitorData", { tag: "new", name: "New", monitor_type: "NONE" })).toBe(403);
    expect(await status("cloneMonitor", { sourceTag: "mine", newTag: "copy", newName: "Copy" })).toBe(403);
    expect(await status("storeMonitorData", { id: mine, tag: "renamed" })).toBe(403);
  });

  it("adds only its own monitors to its group, and keeps the members it was given", async () => {
    const group = await addMonitor("group", [pageA], "GROUP", { monitors: [{ tag: "theirs", weight: 1 }] });
    const save = (...tags: string[]) =>
      status("storeMonitorData", {
        id: group,
        tag: "group",
        name: "Group",
        monitor_type: "GROUP",
        type_data: JSON.stringify({ monitors: tags.map((tag) => ({ tag, weight: 1 })) }),
      });
    expect(await save("theirs", "mine")).toBe(200);
    expect(await save("theirs", "mine", "shared")).toBe(403);
    expect(await save("theirs", "mine", "unplaced")).toBe(403);
  });

  it("puts on a page only a monitor it could already change", async () => {
    await SetRolePageScope("team_a", [pageA, pageB]);
    expect(await status("addMonitorToPage", { page_id: pageA, monitor_tag: "unplaced" })).toBe(403);
    expect(await status("addMonitorToPage", { page_id: pageA, monitor_tag: "theirs" })).toBe(200);
    await SetRolePageScope("team_a", [pageA]);
    await knex("pages_monitors").where({ page_id: pageA, monitor_tag: "theirs" }).delete();
    expect(await status("addMonitorToPage", { page_id: pageA, monitor_tag: "theirs" })).toBe(403);
  });

  it("is limited for the monitor actions of other permissions too", async () => {
    const theirs = (await knex("monitors").where({ tag: "theirs" }).first()).id;
    const slo = { name: "Uptime", scope_type: "MONITOR", scope_ref: "theirs", objective_percent: 99, window_days: 30 };
    expect(await status("saveSlaTarget", slo)).toBe(403);
    expect(await status("updateMonitorTriggers", { id: theirs, down_trigger: null })).toBe(403);
  });

  it("leaves an unlimited role as it was", async () => {
    await SetRolePageScope("team_a", []);
    expect(await categorise("unplaced")).toBe(200);
  });
});

describe("incidents under a page limit", () => {
  const comment = (incident_id: number) =>
    status("addComment", { incident_id, comment: "Looking", state: "INVESTIGATING", commented_at: 1_700_000_100 });
  const draft = { title: "Outage", start_date_time: 1_700_000_000 };

  beforeEach(async () => {
    await SetRolePageScope("team_a", [pageA]);
    await addMonitor("mine", [pageA]);
    await addMonitor("theirs", [pageB]);
  });

  it("opens one that is not global, and attaches only its monitors", async () => {
    expect(await status("createIncident", draft)).toBe(403);
    expect(await status("createIncident", { ...draft, is_global: "YES" })).toBe(403);
    const created = await call("createIncident", { ...draft, is_global: "NO" });
    expect(created.status).toBe(200);
    const id = created.body.incident_id;

    expect(await comment(id)).toBe(403);
    expect(await status("addMonitor", { incident_id: id, monitor_tag: "theirs", component_impact: "DEGRADED" })).toBe(
      403,
    );
    expect(await status("addMonitor", { incident_id: id, monitor_tag: "mine", component_impact: "DEGRADED" })).toBe(
      200,
    );
    expect(await comment(id)).toBe(200);
    expect(await status("updateIncident", { id, is_global: "YES" })).toBe(403);
    expect(await status("updateIncident", { id, title: "Ours" })).toBe(200);
  });

  it.each([
    ["a global one", ["mine"], "YES"],
    ["one that also affects another page", ["mine", "theirs"], "NO"],
  ])("is refused %s", async (_label, tags, is_global) => {
    const id = await addIncident(tags, is_global);
    expect(await comment(id)).toBe(403);
    expect(await status("updateIncident", { id, title: "x" })).toBe(403);
    expect(await status("deleteIncident", { incident_id: id })).toBe(403);
    expect(await status("removeMonitor", { incident_id: id, monitor_tag: "theirs" })).toBe(403);
    expect(await status("savePostmortem", { incident_id: id })).toBe(403);
    expect(await status("publishIncident", { id })).toBe(403);
  });

  it("is refused a backfill that is global or reaches another page", async () => {
    const row = (...tags: string[]) => ({
      ...draft,
      end_date_time: 1_700_000_600,
      components: tags.map((monitor_tag) => ({ monitor_tag, component_impact: "MAJOR_OUTAGE" })),
    });
    expect(await status("backfillIncidents", { incidents: [row()] })).toBe(403);
    expect(await status("backfillIncidents", { incidents: [row("mine"), row("theirs")] })).toBe(403);
    expect(await knex("incidents")).toEqual([]);
  });
});

describe("maintenances under a page limit", () => {
  const window = {
    title: "Work",
    start_date_time: 1_900_000_000,
    rrule: "FREQ=MINUTELY;COUNT=1",
    duration_seconds: 60,
  };
  const entry = (monitor_tag: string) => ({ monitor_tag, monitor_impact: "MAINTENANCE" });

  beforeEach(async () => {
    await SetRolePageScope("team_a", [pageA]);
    await addMonitor("mine", [pageA]);
    await addMonitor("theirs", [pageB]);
  });

  it("schedules only its own monitors, never globally", async () => {
    expect(await status("createMaintenance", { ...window, monitors: [entry("mine")] })).toBe(403);
    expect(await status("createMaintenance", { ...window, is_global: "NO", monitors: [entry("theirs")] })).toBe(403);
    const created = await call("createMaintenance", { ...window, is_global: "NO", monitors: [entry("mine")] });
    expect(created.status).toBe(200);
    const id = created.body.maintenance_id;

    expect(await status("addMonitorToMaintenance", { maintenance_id: id, monitor_tag: "theirs" })).toBe(403);
    expect(await status("updateMaintenance", { id, monitors: [entry("theirs")] })).toBe(403);
    expect(await status("updateMaintenance", { id, is_global: "YES" })).toBe(403);
    expect(await status("updateMaintenance", { id, title: "Ours" })).toBe(200);
  });

  it("is refused another's, and moving an event into it", async () => {
    const theirs = await addMaintenance(["theirs"]);
    const mine = await addMaintenance(["mine"]);
    const [event] = await knex("maintenances_events").insert({
      maintenance_id: mine,
      start_date_time: 1_900_000_000,
      end_date_time: 1_900_000_600,
      status: "SCHEDULED",
    });
    expect(await status("deleteMaintenance", { id: theirs })).toBe(403);
    expect(await status("createMaintenanceEvent", { maintenance_id: theirs })).toBe(403);
    expect(await status("updateMaintenanceEvent", { id: event, maintenance_id: theirs })).toBe(403);
    expect(await status("deleteMaintenanceEvent", { id: event })).toBe(200);
  });
});

describe("alerts under a page limit", () => {
  beforeEach(async () => {
    await SetRolePageScope("team_a", [pageA]);
    await addMonitor("mine", [pageA]);
    await addMonitor("theirs", [pageB]);
  });

  it("changes a config only when it covers every monitor in it", async () => {
    const mine = await addAlertConfig(["mine"]);
    const mixed = await addAlertConfig(["mine", "theirs"]);
    const burn = await addAlertConfig([], "SLO_BURN_RATE");
    expect(await status("toggleMonitorAlertConfigStatus", { id: mine })).toBe(200);
    expect(await status("toggleMonitorAlertConfigStatus", { id: mixed })).toBe(403);
    expect(await status("deleteMonitorAlertConfig", { id: burn })).toBe(403);
    expect(await status("updateMonitorAlertConfig", { id: mine, monitor_tags: ["theirs"] })).toBe(403);
    expect(await status("createMonitorAlertConfig", { alert_for: "STATUS", monitor_tags: ["theirs"] })).toBe(403);
    expect(await status("createMonitorAlertConfig", { alert_for: "SLO_BURN_RATE" })).toBe(403);
  });

  it("does not delete another page's incident along with its own alert", async () => {
    const config = await addAlertConfig(["mine"]);
    const incident = await addIncident(["theirs"]);
    const [alert] = await knex("monitor_alerts_v2").insert({
      config_id: config,
      monitor_tag: "mine",
      alert_status: "TRIGGERED",
    });
    expect(await status("deleteMonitorAlertV2", { id: alert, deleteIncident: true, incident_id: incident })).toBe(403);
    expect(await knex("incidents")).toHaveLength(1);
  });
});

describe("API keys under a page limit", () => {
  beforeEach(async () => {
    await SetRolePageScope("team_a", [pageA]);
  });

  const create = (scopes?: string[]) => call("createNewApiKey", { name: "ci", scopes });

  it("refuses a key the permission the role limits", async () => {
    const response = await create(["monitors.read", "incidents.write"]);
    expect(response.status).toBe(500);
    expect(response.body.error).toBe("You cannot grant a permission your role limits to status pages: incidents.write");
    expect(await knex("api_keys")).toHaveLength(0);
  });

  it("creates a read-only key, since the limit is on changes", async () => {
    expect((await create(["monitors.read"])).status).toBe(200);
  });

  it("creates the key once an unlimited role grants the permission too", async () => {
    await addRole("everywhere", ["incidents.write"]);
    await giveUser("everywhere");
    expect((await create(["incidents.write"])).status).toBe(200);
  });

  it("does not rotate a key into the hands of a limited user", async () => {
    const [id] = await knex("api_keys").insert({
      name: "org-wide",
      hashed_key: "h",
      masked_key: "m",
      scopes: JSON.stringify(["incidents.write"]),
    });
    expect((await call("rotateApiKey", { id })).status).toBe(500);
    const keys = await knex("api_keys");
    expect(keys.map((key) => key.name)).toEqual(["org-wide"]);
  });

  it("narrows a person and not a key, whatever the key's id", async () => {
    const updatePage = definitions.get("updatePage")!;
    const check = (ctx: PageScopeContext) => requirePageScope("updatePage", updatePage, { id: pageB }, ctx);
    await expect(check({ user: { id: 1 } })).rejects.toMatchObject({ status: 403 });
    await expect(check({ actor: { type: "user", id: 1 } })).rejects.toMatchObject({ status: 403 });
    await expect(check({ actor: { type: "api_key", id: 1 } })).resolves.toBeUndefined();
  });
});

describe("every action under a limited permission", () => {
  it("is one an API key cannot be given by a limited role", () => {
    const permissions = { ...ACTION_PERMISSION_MAP, ...ORG_ACTION_PERMISSION_MAP };
    const narrowed = [...definitions.values()]
      .filter((d) => d.pageTargets)
      .map((d) => String(d.permission ?? permissions[d.action]));
    expect(narrowed.filter((permission) => !PAGE_LIMITED_PERMISSIONS.has(permission))).toEqual([]);
    expect(LIMITED_PERMISSIONS.filter((permission) => !PAGE_LIMITED_PERMISSIONS.has(permission))).toEqual([]);
  });

  it("says which pages it writes", () => {
    const permissions = { ...ACTION_PERMISSION_MAP, ...ORG_ACTION_PERMISSION_MAP };
    const limited = [...definitions.values()].filter((d) =>
      LIMITED_PERMISSIONS.includes(String(d.permission ?? permissions[d.action])),
    );
    expect(limited.length).toBeGreaterThan(50);
    expect(limited.filter((d) => !d.pageTargets).map((d) => d.action)).toEqual([]);
  });
});

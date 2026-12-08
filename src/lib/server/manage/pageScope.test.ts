import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";
import type { RequestEvent } from "@sveltejs/kit";
import type { AnyActionDefinition } from "./types";

// KENER-69: a role limited to some status pages, enforced by the admin action pipeline.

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
vi.mock("./registry.js", () => ({ getActionDefinition: (action: string) => definitions.get(action) }));
vi.mock("./middleware/authenticate.js", () => ({
  authenticate: async () => ({
    user: { id: 1, email: "editor@example.com" },
    permissions: new Set(["pages.write", "slo.write", "roles.assign_permissions"]),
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
import { GetRolePageScope, GetUserPageScope, SetRolePageScope } from "$lib/server/controllers/pageScopeController";
import { runAction } from "./pipeline";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const actionFiles = import.meta.glob<{ default: AnyActionDefinition }>(["./actions/*/*.ts", "!./actions/*/*.test.ts"]);
const raw = (db as unknown as { knex: Knex }).knex;
const knex = defaultOrgKnex(raw);

const PAGE_WRITE_ACTIONS = Object.entries({ ...ACTION_PERMISSION_MAP, ...ORG_ACTION_PERMISSION_MAP })
  .filter(([, permission]) => permission === "pages.write")
  .map(([action]) => action);

async function load(action: string): Promise<AnyActionDefinition> {
  const path = Object.keys(actionFiles).find((p) => p.endsWith(`/${action}.ts`));
  if (!path) throw new Error(`no file for action ${action}`);
  return (await actionFiles[path]()).default;
}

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
  for (const action of [...PAGE_WRITE_ACTIONS, "saveSlaTarget", "deleteSlaTarget", "setRolePageScope"]) {
    definitions.set(action, await load(action));
  }
  await knex("users").insert({ id: 1, email: "editor@example.com", name: "Editor", password_hash: "x" });
  await raw("org_members").insert({ org_id: DEFAULT_ORG_ID, user_id: 1 });
  for (const id of ["pages.read", "pages.write", "slo.write"]) {
    await raw("permissions").insert({ id, permission_name: id }).onConflict("id").ignore();
  }
});

afterAll(async () => {
  await raw.destroy();
});

beforeEach(async () => {
  enterOrg(DEFAULT_ORG_ID);
  for (const table of ["role_page_scope", "users_roles", "roles_permissions", "roles", "sla_targets", "page_domains"]) {
    await raw(table).delete();
  }
  await raw("pages").delete();
  pageA = await addPage("team-a");
  pageB = await addPage("team-b");
  [domainB] = await knex("page_domains").insert({ page_id: pageB, hostname: "b.example.com", status: "PENDING" });
  await addRole("team_a", ["pages.write", "slo.write"]);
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

describe("every pages.write action", () => {
  it("says which pages it writes", async () => {
    expect(PAGE_WRITE_ACTIONS.length).toBeGreaterThan(5);
    for (const action of PAGE_WRITE_ACTIONS) {
      expect([action, typeof (await load(action)).pageTargets]).toEqual([action, "function"]);
    }
  });
});

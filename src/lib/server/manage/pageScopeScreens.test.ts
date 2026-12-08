import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";
import type { RequestEvent } from "@sveltejs/kit";
import type { AnyActionDefinition } from "./types";

// KENER-69: what the roles sheet and the pages list ask about page limits.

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

const definitions = new Map<string, AnyActionDefinition>();
const caller = vi.hoisted(() => ({ permissions: new Set<string>() }));
vi.mock("./registry.js", () => ({ getActionDefinition: (action: string) => definitions.get(action) }));
vi.mock("./middleware/authenticate.js", () => ({
  authenticate: async () => ({
    user: { id: 1, email: "editor@example.com" },
    permissions: caller.permissions,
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
import getMyPageLimit from "./actions/pages/getMyPageLimit";
import getRolePageScope from "./actions/roles/getRolePageScope";
import { runAction } from "./pipeline";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const raw = (db as unknown as { knex: Knex }).knex;
const knex = defaultOrgKnex(raw);

async function call(action: string, data: Record<string, unknown> = {}) {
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

async function addPage(path: string, orgId = DEFAULT_ORG_ID): Promise<number> {
  const [id] = await knex("pages").insert({ org_id: orgId, page_path: path, page_title: path, page_header: path });
  return id;
}

async function addRole(id: string, pages: number[]) {
  await knex("roles").insert({ id, role_name: id, readonly: 0, status: "ACTIVE" });
  await knex("roles_permissions").insert({ roles_id: id, permissions_id: "pages.write", status: "ACTIVE" });
  await knex("users_roles").insert({ roles_id: id, users_id: 1 });
  for (const page_id of pages) await knex("role_page_scope").insert({ roles_id: id, page_id });
}

beforeAll(async () => {
  const names = Object.keys(migrations).sort();
  await raw.migrate.latest({
    migrationSource: {
      getMigrations: async () => names,
      getMigrationName: (name: string) => name,
      getMigration: async (name: string) => migrations[name],
    },
  });
  for (const definition of [getMyPageLimit, getRolePageScope] as AnyActionDefinition[]) {
    definitions.set(definition.action, definition);
  }
  await knex("users").insert({ id: 1, email: "editor@example.com", name: "Editor", password_hash: "x" });
  await raw("org_members").insert({ org_id: DEFAULT_ORG_ID, user_id: 1 });
  await raw("permissions").insert({ id: "pages.write", permission_name: "pages.write" }).onConflict("id").ignore();
}, 60_000);

afterAll(async () => {
  await raw.destroy();
});

beforeEach(async () => {
  enterOrg(DEFAULT_ORG_ID);
  caller.permissions = new Set(["pages.read", "pages.write", "roles.read"]);
  for (const table of ["role_page_scope", "users_roles", "roles_permissions", "roles"]) await knex(table).delete();
  await raw("pages").delete();
  pageA = await addPage("a");
  pageB = await addPage("b");
});

describe("getMyPageLimit", () => {
  it("names the pages a limited caller may edit", async () => {
    await addRole("team", [pageB]);
    expect((await call("getMyPageLimit")).body).toEqual({ page_ids: [pageB] });
  });

  it("is null once any granting role is unlimited", async () => {
    await addRole("team", [pageB]);
    await addRole("everything", []);
    expect((await call("getMyPageLimit")).body).toEqual({ page_ids: null });
  });

  it("is null for a caller who cannot write pages at all, whose screen stays as it was", async () => {
    caller.permissions = new Set(["pages.read"]);
    expect((await call("getMyPageLimit")).body).toEqual({ page_ids: null });
  });

  it("needs pages.read", async () => {
    caller.permissions = new Set();
    expect((await call("getMyPageLimit")).status).toBe(403);
  });
});

describe("getRolePageScope", () => {
  it("offers this org's pages to a role admin without pages.read", async () => {
    await raw("orgs").insert({ id: 2, slug: "other", name: "Other", tag_prefix: "o2" }).onConflict("id").ignore();
    await addPage("elsewhere", 2);
    await addRole("team", [pageA]);
    caller.permissions = new Set(["roles.read"]);

    expect((await call("getRolePageScope", { role_id: "team" })).body).toEqual({
      restricted: true,
      page_ids: [pageA],
      pages: [
        { id: pageA, page_path: "a", page_title: "a" },
        { id: pageB, page_path: "b", page_title: "b" },
      ],
    });
  });
});

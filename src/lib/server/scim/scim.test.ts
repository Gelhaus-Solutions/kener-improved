import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";
import type { RequestEvent, RequestHandler } from "@sveltejs/kit";

// KENER-166. SCIM end to end: the route handlers, a real SQLite database with
// every migration, and the request bodies authentik 2026.x sends.

process.env.KENER_SECRET_KEY = "scim-test-secret";

vi.mock("$lib/server/db/db", async () => {
  const { default: DbImpl } = await import("$lib/server/db/dbimpl");
  return {
    default: new DbImpl({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true }),
  };
});

import db from "$lib/server/db/db";
import { runWithOrg } from "$lib/server/db/orgContext";
import { provisionOrgRoles } from "$lib/server/db/provisionOrg";
import { flushAuditLog } from "$lib/server/audit/writer";
import { CreateScimToken } from "./token";
import * as Users from "../../../routes/(scim)/api/scim/v2/Users/+server";
import * as User from "../../../routes/(scim)/api/scim/v2/Users/[id]/+server";
import * as Groups from "../../../routes/(scim)/api/scim/v2/Groups/+server";
import * as Group from "../../../routes/(scim)/api/scim/v2/Groups/[id]/+server";
import * as Spc from "../../../routes/(scim)/api/scim/v2/ServiceProviderConfig/+server";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = (db as unknown as { knex: Knex }).knex;

const ISSUER = "https://auth.postiz.example/application/o/kener";
const POSTIZ = 2;
const OTHER = 3;

type Row = Record<string, unknown>;

async function fill(table: string, values: Row): Promise<number> {
  const info = (await knex.raw(`PRAGMA table_info("${table}")`)) as Array<{
    name: string;
    type: string;
    notnull: number;
    dflt_value: unknown;
    pk: number;
  }>;
  const row: Row = { ...values };
  for (const column of info) {
    if (column.name in row || column.pk || !column.notnull || column.dflt_value !== null) continue;
    row[column.name] = /int|real|num|float|double|bool/i.test(column.type) ? 1 : `${table}.${column.name}`;
  }
  const [id] = await knex(table).insert(row);
  return Number(id);
}

async function call(
  handler: RequestHandler,
  method: string,
  path: string,
  opts: { token?: string | null; body?: unknown; params?: Record<string, string> } = {},
): Promise<{ status: number; body: Record<string, unknown> | null; headers: Headers }> {
  const url = new URL(`https://status.postiz.example/api/scim/v2${path}`);
  const headers: Record<string, string> = { "content-type": "application/scim+json", accept: "application/scim+json" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const request = new Request(url, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const event = {
    request,
    url,
    params: opts.params ?? {},
    locals: { requestId: "req-test" },
    getClientAddress: () => "203.0.113.9",
  } as unknown as RequestEvent;
  const response = await handler(event as never);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

/** What authentik's default "SCIM Mapping: User" produces, after `delete_none_values` and `exclude_unset`. */
function authentikUser(
  overrides: Partial<{ userName: string; name: string; email: string; uid: string; active: boolean }>,
) {
  const name = overrides.name ?? "Jane Doe";
  const [givenName, , familyName] = name.includes(" ")
    ? [name.split(" ")[0], "", name.split(" ").slice(1).join(" ")]
    : [name, "", " "];
  return {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
    userName: overrides.userName ?? "jdoe",
    name: { formatted: name.includes(" ") ? name : `${name} `, givenName, familyName },
    displayName: name,
    active: overrides.active ?? true,
    emails: [{ value: overrides.email ?? "jane@postiz.example", type: "other", primary: true }],
    externalId: overrides.uid ?? "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9",
  };
}

let postizToken = "";
let otherToken = "";

async function setIssuer(orgId: number, issuer: string | null): Promise<void> {
  await knex("site_data").where({ org_id: orgId, key: "oidcSettings" }).delete();
  if (issuer === null) return;
  await knex("site_data").insert({
    org_id: orgId,
    key: "oidcSettings",
    value: JSON.stringify({ enabled: true, issuer_url: `${issuer}/`, client_id: "kener", default_role_id: "" }),
    data_type: "object",
  });
}

async function membership(orgId: number, userId: number) {
  return await knex("org_members").where({ org_id: orgId, user_id: userId }).first();
}

async function roles(orgId: number, userId: number): Promise<string[]> {
  return (await knex("users_roles").where({ org_id: orgId, users_id: userId }).pluck("roles_id")).sort();
}

beforeAll(async () => {
  await knex.migrate.latest({
    migrationSource: {
      getMigrations: async () => Object.keys(migrations).sort(),
      getMigrationName: (name: string) => name.slice("/migrations/".length),
      getMigration: async (name: string) => migrations[name],
    },
  });
  for (const [id, slug] of [
    [POSTIZ, "postiz"],
    [OTHER, "other"],
  ] as const) {
    await knex("orgs").insert({ id, slug, name: slug, status: "ACTIVE", is_default: false, tag_prefix: `${slug}-` });
    await provisionOrgRoles(knex, id);
  }
  await setIssuer(POSTIZ, ISSUER);
  await setIssuer(OTHER, "https://id.other.example");
  postizToken = (await runWithOrg(POSTIZ, () => CreateScimToken(null))).token;
  otherToken = (await runWithOrg(OTHER, () => CreateScimToken(null))).token;
});

beforeEach(async () => {
  await knex("scim_group_members").delete();
  await knex("scim_groups").delete();
  await knex("scim_users").delete();
  await knex("sessions").delete();
  await knex("users_roles").delete();
  await knex("oidc_group_role_mappings").delete();
  await knex("org_members").delete();
  await knex("users").delete();
  await knex("audit_log").delete();
  await setIssuer(POSTIZ, ISSUER);
});

async function createJane(overrides = {}) {
  const res = await call(Users.POST, "POST", "/Users", { token: postizToken, body: authentikUser(overrides) });
  expect(res.status).toBe(201);
  return res;
}

describe("authentication", () => {
  it("refuses a request without a token, with a SCIM error and a Bearer challenge", async () => {
    const res = await call(Users.GET, "GET", "/Users");
    expect(res.status).toBe(401);
    expect(res.body?.schemas).toEqual(["urn:ietf:params:scim:api:messages:2.0:Error"]);
    expect(res.headers.get("www-authenticate")).toMatch(/^Bearer/);
  });

  it("refuses a wrong token and an API key", async () => {
    expect((await call(Users.GET, "GET", "/Users", { token: "kener_scim_" + "0".repeat(64) })).status).toBe(401);
    expect((await call(Users.GET, "GET", "/Users", { token: "kener_" + "0".repeat(64) })).status).toBe(401);
  });

  it("stores only the token's hash, and replacing it ends the old one", async () => {
    const stored = await knex("scim_tokens").where({ org_id: OTHER }).first();
    expect(stored.token_hash).not.toContain(otherToken);
    expect(JSON.stringify(stored)).not.toContain(otherToken);

    const old = otherToken;
    otherToken = (await runWithOrg(OTHER, () => CreateScimToken(null))).token;
    expect((await call(Users.GET, "GET", "/Users", { token: old })).status).toBe(401);
    expect((await call(Users.GET, "GET", "/Users", { token: otherToken })).status).toBe(200);
  });

  it("audits a refused token without recording it", async () => {
    await call(Users.GET, "GET", "/Users", { token: "kener_scim_" + "1".repeat(64) });
    await flushAuditLog();
    const row = await knex("audit_log").where({ action: "scim.auth" }).first();
    expect(row.outcome).toBe("denied");
    expect(JSON.stringify(row)).not.toContain("1".repeat(64));
  });
});

describe("ServiceProviderConfig", () => {
  it("says what authentik checks before it syncs: PATCH and filtering", async () => {
    const res = await call(Spc.GET, "GET", "/ServiceProviderConfig", { token: postizToken });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/scim+json");
    expect(res.body).toMatchObject({
      patch: { supported: true },
      filter: { supported: true, maxResults: 200 },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
    });
  });
});

describe("Users", () => {
  it("creates a user from authentik's body, ready for its first OIDC sign-in", async () => {
    const res = await createJane();
    const id = Number(res.body?.id);
    expect(res.body).toMatchObject({
      userName: "jdoe",
      externalId: authentikUser({}).externalId,
      displayName: "Jane Doe",
      active: true,
      emails: [{ value: "jane@postiz.example", primary: true }],
    });
    expect(res.headers.get("location")).toBe(`https://status.postiz.example/api/scim/v2/Users/${id}`);

    const user = await knex("users").where({ id }).first();
    expect(user).toMatchObject({
      email: "jane@postiz.example",
      name: "Jane Doe",
      auth_provider: "oidc",
      oidc_issuer: ISSUER,
      oidc_sub: authentikUser({}).externalId,
      is_active: 1,
      is_verified: 1,
      password_hash: "",
    });
    expect(!!(await membership(POSTIZ, id)).is_active).toBe(true);
    expect(await roles(POSTIZ, id)).toEqual(["o2_member"]);

    await flushAuditLog();
    const audit = await knex("audit_log").where({ action: "scim.user.create" }).first();
    expect(audit).toMatchObject({ org_id: POSTIZ, actor_type: "scim", outcome: "ok", target_id: String(id) });
  });

  it("answers a repeated create with 409, and finds the user by the filter authentik then sends", async () => {
    await createJane();
    const again = await call(Users.POST, "POST", "/Users", { token: postizToken, body: authentikUser({}) });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ scimType: "uniqueness", status: "409" });

    const found = await call(Users.GET, "GET", `/Users?filter=${encodeURIComponent('userName eq "JDOE"')}`, {
      token: postizToken,
    });
    expect(found.body).toMatchObject({ totalResults: 1, itemsPerPage: 1, startIndex: 1 });
    expect((found.body?.Resources as Row[])[0].userName).toBe("jdoe");
  });

  it("never takes over an account by its email address", async () => {
    await fill("users", { id: 100, email: "jane@postiz.example", name: "Local Jane", password_hash: "x" });
    await fill("org_members", { org_id: 1, user_id: 100 });
    const res = await call(Users.POST, "POST", "/Users", { token: postizToken, body: authentikUser({}) });
    expect(res.status).toBe(409);
    expect(await membership(POSTIZ, 100)).toBeUndefined();
    expect(await knex("scim_users").count({ n: "*" }).first()).toMatchObject({ n: 0 });
    const user = await knex("users").where({ id: 100 }).first();
    expect(user.oidc_sub).toBeNull();
  });

  it("adopts the provider's own account, by issuer and subject, without touching its other org", async () => {
    await fill("users", {
      id: 101,
      email: "enno@postiz.example",
      name: "Enno",
      password_hash: "",
      auth_provider: "oidc",
      oidc_issuer: ISSUER,
      oidc_sub: "sub-enno",
    });
    await fill("org_members", { org_id: 1, user_id: 101 });
    const res = await call(Users.POST, "POST", "/Users", {
      token: postizToken,
      body: authentikUser({ userName: "enno", name: "Enno G", email: "enno@postiz.example", uid: "sub-enno" }),
    });
    expect(res.status).toBe(201);
    expect(res.body?.id).toBe("101");
    expect(await roles(POSTIZ, 101)).toEqual(["o2_member"]);
    expect((await knex("users").where({ id: 101 }).first()).name).toBe("Enno G");

    // Deactivated here only: the account and the other org stay.
    await fill("sessions", { id: "s-org1", user_id: 101, active_org_id: 1 });
    await fill("sessions", { id: "s-org2", user_id: 101, active_org_id: POSTIZ });
    const off = await call(User.PUT, "PUT", "/Users/101", {
      token: postizToken,
      params: { id: "101" },
      body: {
        ...authentikUser({
          userName: "enno",
          name: "Enno G",
          email: "enno@postiz.example",
          uid: "sub-enno",
          active: false,
        }),
        id: "101",
      },
    });
    expect(off.status).toBe(200);
    expect(off.body?.active).toBe(false);
    expect((await knex("users").where({ id: 101 }).first()).is_active).toBe(1);
    expect(!!(await membership(POSTIZ, 101)).is_active).toBe(false);
    expect(!!(await membership(1, 101)).is_active).toBe(true);
    expect((await knex("sessions").where({ id: "s-org1" }).first()).revoked_at).toBeNull();
    expect((await knex("sessions").where({ id: "s-org2" }).first()).revoked_at).not.toBeNull();
    expect(await db.isOrgMember(POSTIZ, 101)).toBe(false);
    expect(await db.isOrgMember(1, 101)).toBe(true);
  });

  it("does not adopt an account another provider issued with the same subject", async () => {
    await fill("users", {
      id: 102,
      email: "x@other.example",
      name: "X",
      password_hash: "",
      auth_provider: "oidc",
      oidc_issuer: "https://id.other.example",
      oidc_sub: "shared-sub",
    });
    const res = await call(Users.POST, "POST", "/Users", {
      token: postizToken,
      body: authentikUser({ userName: "x", email: "new-x@postiz.example", uid: "shared-sub" }),
    });
    expect(res.status).toBe(201);
    expect(res.body?.id).not.toBe("102");
  });

  it("deactivates on authentik's PUT with active false: account, membership and every session", async () => {
    const id = Number((await createJane()).body?.id);
    await fill("sessions", { id: "s-jane", user_id: id, active_org_id: POSTIZ });
    const epoch = (await knex("users").where({ id }).first()).session_epoch;

    const res = await call(User.PUT, "PUT", `/Users/${id}`, {
      token: postizToken,
      params: { id: String(id) },
      body: { ...authentikUser({ active: false }), id: String(id) },
    });
    expect(res.status).toBe(200);
    expect(res.body?.active).toBe(false);
    const user = await knex("users").where({ id }).first();
    expect(user.is_active).toBe(0);
    expect(user.session_epoch).toBeGreaterThan(epoch);
    expect(!!(await membership(POSTIZ, id)).is_active).toBe(false);
    expect((await knex("sessions").where({ id: "s-jane" }).first()).revoked_reason).toBe("scim_deactivated");

    const back = await call(User.PUT, "PUT", `/Users/${id}`, {
      token: postizToken,
      params: { id: String(id) },
      body: { ...authentikUser({ active: true }), id: String(id) },
    });
    expect(back.body?.active).toBe(true);
    expect((await knex("users").where({ id }).first()).is_active).toBe(1);
    expect(!!(await membership(POSTIZ, id)).is_active).toBe(true);
  });

  it("updates name, email and userName from a PUT", async () => {
    const id = Number((await createJane()).body?.id);
    const res = await call(User.PUT, "PUT", `/Users/${id}`, {
      token: postizToken,
      params: { id: String(id) },
      body: {
        ...authentikUser({ userName: "jane.doe", name: "Jane Roe", email: "jane.roe@postiz.example" }),
        id: String(id),
      },
    });
    expect(res.body).toMatchObject({ userName: "jane.doe", displayName: "Jane Roe" });
    expect(await knex("users").where({ id }).first()).toMatchObject({
      name: "Jane Roe",
      email: "jane.roe@postiz.example",
    });
  });

  it("keeps an email another account holds off the user, and still applies the deactivation", async () => {
    const id = Number((await createJane()).body?.id);
    await fill("users", { id: 103, email: "taken@example.com", name: "T", password_hash: "x" });
    const res = await call(User.PUT, "PUT", `/Users/${id}`, {
      token: postizToken,
      params: { id: String(id) },
      body: { ...authentikUser({ email: "taken@example.com", active: false }), id: String(id) },
    });
    expect(res.status).toBe(200);
    expect(res.body?.active).toBe(false);
    expect((await knex("users").where({ id }).first()).email).toBe("jane@postiz.example");
  });

  it("refuses to change externalId", async () => {
    const id = Number((await createJane()).body?.id);
    const res = await call(User.PUT, "PUT", `/Users/${id}`, {
      token: postizToken,
      params: { id: String(id) },
      body: authentikUser({ uid: "another-subject" }),
    });
    expect(res.status).toBe(400);
    expect(res.body?.scimType).toBe("mutability");
  });

  it("applies Entra- and Okta-style PATCH operations", async () => {
    const id = Number((await createJane()).body?.id);
    const patch = (Operations: unknown[]) =>
      call(User.PATCH, "PATCH", `/Users/${id}`, {
        token: postizToken,
        params: { id: String(id) },
        body: { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations },
      });

    const off = await patch([{ op: "Replace", path: "active", value: "False" }]);
    expect(off.status).toBe(200);
    expect(off.body?.active).toBe(false);
    expect((await knex("users").where({ id }).first()).is_active).toBe(0);

    expect((await patch([{ op: "replace", value: { active: true } }])).body?.active).toBe(true);

    await patch([
      { op: "replace", path: 'emails[type eq "work"].value', value: "jane.new@postiz.example" },
      { op: "replace", path: "name.familyName", value: "Smith" },
      { op: "replace", path: "name.givenName", value: "Janet" },
    ]);
    expect(await knex("users").where({ id }).first()).toMatchObject({
      email: "jane.new@postiz.example",
      name: "Janet Smith",
    });

    const bad = await patch([{ op: "move", path: "active", value: true }]);
    expect(bad.status).toBe(400);
    expect(bad.body?.scimType).toBe("invalidSyntax");
  });

  it("deletes by removing the membership, roles and link, never the account", async () => {
    const id = Number((await createJane()).body?.id);
    await fill("sessions", { id: "s-del", user_id: id, active_org_id: POSTIZ });
    const res = await call(User.DELETE, "DELETE", `/Users/${id}`, { token: postizToken, params: { id: String(id) } });
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect(await membership(POSTIZ, id)).toBeUndefined();
    expect(await roles(POSTIZ, id)).toEqual([]);
    expect(await knex("users").where({ id }).first()).toMatchObject({ is_active: 0 });
    expect((await knex("sessions").where({ id: "s-del" }).first()).revoked_at).not.toBeNull();
    expect(
      (await call(User.GET, "GET", `/Users/${id}`, { token: postizToken, params: { id: String(id) } })).status,
    ).toBe(404);

    // Provisioned again, the same account comes back, active.
    const again = await createJane();
    expect(again.body?.id).toBe(String(id));
    expect((await knex("users").where({ id }).first()).is_active).toBe(1);
  });

  it("never deactivates the instance owner's account", async () => {
    await fill("users", {
      id: 104,
      email: "owner@example.com",
      name: "Owner",
      password_hash: "x",
      is_owner: "YES",
      auth_provider: "oidc",
      oidc_issuer: ISSUER,
      oidc_sub: "sub-owner",
    });
    const res = await call(Users.POST, "POST", "/Users", {
      token: postizToken,
      body: authentikUser({ userName: "owner", email: "owner@example.com", uid: "sub-owner", active: false }),
    });
    expect(res.status).toBe(201);
    expect((await knex("users").where({ id: 104 }).first()).is_active).toBe(1);
    expect(!!(await membership(POSTIZ, 104)).is_active).toBe(false);
  });

  it("reaches no user of another org", async () => {
    const id = Number((await createJane()).body?.id);
    const params = { id: String(id) };
    expect((await call(User.GET, "GET", `/Users/${id}`, { token: otherToken, params })).status).toBe(404);
    expect(
      (
        await call(User.PUT, "PUT", `/Users/${id}`, {
          token: otherToken,
          params,
          body: authentikUser({ active: false }),
        })
      ).status,
    ).toBe(404);
    expect((await call(User.DELETE, "DELETE", `/Users/${id}`, { token: otherToken, params })).status).toBe(404);
    expect((await call(Users.GET, "GET", "/Users", { token: otherToken })).body?.totalResults).toBe(0);
    expect((await knex("users").where({ id }).first()).is_active).toBe(1);
  });

  it("refuses a create while the org has no OIDC issuer", async () => {
    await setIssuer(POSTIZ, null);
    const res = await call(Users.POST, "POST", "/Users", { token: postizToken, body: authentikUser({}) });
    expect(res.status).toBe(400);
    expect(await knex("users").where({ email: "jane@postiz.example" }).first()).toBeUndefined();
  });

  it("pages with startIndex and count", async () => {
    for (let i = 0; i < 3; i++) {
      await createJane({ userName: `u${i}`, email: `u${i}@postiz.example`, uid: `sub-${i}` });
    }
    const page = await call(Users.GET, "GET", "/Users?startIndex=2&count=1", { token: postizToken });
    expect(page.body).toMatchObject({ totalResults: 3, itemsPerPage: 1, startIndex: 2 });
    expect((page.body?.Resources as Row[])[0].userName).toBe("u1");
  });

  it("refuses a filter it cannot read rather than guessing", async () => {
    const res = await call(Users.GET, "GET", `/Users?filter=${encodeURIComponent('userName co "j"')}`, {
      token: postizToken,
    });
    expect(res.status).toBe(400);
    expect(res.body?.scimType).toBe("invalidFilter");
  });
});

describe("Groups", () => {
  it("maps authentik's group, created then filled by PATCH, onto roles", async () => {
    const id = (await createJane()).body?.id as string;
    await fill("oidc_group_role_mappings", { org_id: POSTIZ, oidc_group: "kener-admins", role_id: "o2_admin" });

    const created = await call(Groups.POST, "POST", "/Groups", {
      token: postizToken,
      body: {
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
        displayName: "kener-admins",
        externalId: "4f1c2b3a-0000-4000-8000-000000000001",
      },
    });
    expect(created.status).toBe(201);
    const groupId = created.body?.id as string;
    const patch = (Operations: unknown[]) =>
      call(Group.PATCH, "PATCH", `/Groups/${groupId}`, {
        token: postizToken,
        params: { id: groupId },
        body: { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations },
      });

    const before = (
      await knex("users")
        .where({ id: Number(id) })
        .first()
    ).session_epoch;
    expect((await patch([{ op: "add", path: "members", value: [{ value: id }] }])).status).toBe(200);
    expect(await roles(POSTIZ, Number(id))).toEqual(["o2_admin"]);
    expect(
      (
        await knex("users")
          .where({ id: Number(id) })
          .first()
      ).session_epoch,
    ).toBeGreaterThan(before);

    // authentik renames with a path-less replace; the new name maps to nothing.
    await patch([
      { op: "replace", value: { displayName: "kener-viewers", externalId: "4f1c2b3a-0000-4000-8000-000000000001" } },
    ]);
    expect(await roles(POSTIZ, Number(id))).toEqual(["o2_member"]);
    await patch([{ op: "replace", value: { displayName: "kener-admins" } }]);
    expect(await roles(POSTIZ, Number(id))).toEqual(["o2_admin"]);

    await patch([{ op: "remove", path: `members[value eq "${id}"]` }]);
    expect(await roles(POSTIZ, Number(id))).toEqual(["o2_member"]);

    const got = await call(Group.GET, "GET", `/Groups/${groupId}`, { token: postizToken, params: { id: groupId } });
    expect(got.body).toMatchObject({ displayName: "kener-admins", members: [] });
  });

  it("ignores members this org's provider does not manage", async () => {
    await fill("users", { id: 105, email: "stranger@example.com", name: "S", password_hash: "x" });
    const created = await call(Groups.POST, "POST", "/Groups", {
      token: postizToken,
      body: { displayName: "g", members: [{ value: "105" }, { value: "1" }] },
    });
    expect(created.status).toBe(201);
    expect(created.body?.members).toEqual([]);
    expect(await roles(POSTIZ, 105)).toEqual([]);
  });

  it("keeps a hand-given role when groups change, and drops group roles when the group goes", async () => {
    const id = Number((await createJane()).body?.id);
    await fill("oidc_group_role_mappings", { org_id: POSTIZ, oidc_group: "ops", role_id: "o2_admin" });
    await fill("users_roles", { org_id: POSTIZ, users_id: id, roles_id: "o2_editor" });
    const created = await call(Groups.POST, "POST", "/Groups", {
      token: postizToken,
      body: { displayName: "ops", members: [{ value: String(id) }] },
    });
    expect(await roles(POSTIZ, id)).toEqual(["o2_admin", "o2_editor"]);
    const groupId = created.body?.id as string;
    expect(
      (await call(Group.DELETE, "DELETE", `/Groups/${groupId}`, { token: postizToken, params: { id: groupId } }))
        .status,
    ).toBe(204);
    expect(await roles(POSTIZ, id)).toEqual(["o2_editor", "o2_member"]);
  });

  it("answers a duplicate displayName with 409 and finds it by filter", async () => {
    await call(Groups.POST, "POST", "/Groups", { token: postizToken, body: { displayName: "dup" } });
    const again = await call(Groups.POST, "POST", "/Groups", { token: postizToken, body: { displayName: "dup" } });
    expect(again.status).toBe(409);
    const found = await call(Groups.GET, "GET", `/Groups?filter=${encodeURIComponent('displayName eq "dup"')}`, {
      token: postizToken,
    });
    expect(found.body?.totalResults).toBe(1);
    expect((await call(Groups.GET, "GET", "/Groups", { token: otherToken })).body?.totalResults).toBe(0);
  });
});

import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";
import type { Cookies } from "@sveltejs/kit";

// KENER-33: instance-scoped settings (retention, MFA policy, event bus consumer
// modes) land at org 0 and decide for every org, so only the instance
// superadmin may write them. An org's own `settings.write` or `eventbus.write`
// is not enough, in the default org or any other.

vi.mock("$lib/server/db/db", async () => {
  const { default: DbImpl } = await import("$lib/server/db/dbimpl");
  return {
    default: new DbImpl({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true }),
  };
});
vi.mock("$lib/server/queues/alertingQueue", () => ({ default: { push: vi.fn() } }));

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { provisionOrgRoles, roleIdFor } from "$lib/server/db/provisionOrg";
import { CreateSession } from "$lib/server/controllers/sessionController";
import { INSTANCE_ORG_ID } from "$lib/server/controllers/siteDataScope";
import { seed as seedPermissions } from "../../../../../../seeds/permissions";
import { seed as seedRoles } from "../../../../../../seeds/roles";
import { runAction } from "../../pipeline";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = (db as unknown as { knex: Knex }).knex;
const TENANT_ORG_ID = 2;
const INSTANCE_REFUSAL = "Only the instance administrator can change instance settings";
// requireSuperadmin's wording. Both admins hold the permission these actions
// used to need, so this refusal can only be the superadmin gate.
const SUPERADMIN_REFUSAL = "You do not have permission to perform this action";

type Caller = "superadmin" | "defaultAdmin" | "tenantAdmin";
const cookies = {} as Record<Caller, Cookies>;

async function call(caller: Caller, action: string, data: Record<string, unknown>) {
  const response = await runAction({
    request: new Request("http://localhost/manage/api", { method: "POST", body: JSON.stringify({ action, data }) }),
    cookies: cookies[caller],
    url: new URL("http://localhost/manage/api"),
    locals: { requestId: "test" },
    getClientAddress: () => "127.0.0.1",
  } as never);
  return { status: response.status, body: await response.json() };
}

const rowAt = async (key: string, orgId: number) =>
  (await knex("site_data").where({ key, org_id: orgId }).first())?.value as string | undefined;

async function addUser(name: Caller, orgId: number, isOwner: boolean): Promise<void> {
  const email = `${name}@example.com`;
  await knex("users").insert({
    email,
    name,
    password_hash: "x",
    is_active: 1,
    is_verified: 1,
    is_owner: isOwner ? "YES" : "NO",
  });
  const { id } = (await db.getUserByEmail(email))!;
  await knex("users_roles").insert({ users_id: id, roles_id: roleIdFor(orgId, "admin"), org_id: orgId });
  await knex("org_members").insert({ user_id: id, org_id: orgId });
  // "idp" stands in for a cleared second factor, so the MFA gate lets the session through.
  const { token } = await CreateSession({ userId: id, activeOrgId: orgId, mfaLevel: "idp" });
  cookies[name] = { get: (cookie: string) => (cookie === "kener-user" ? token : undefined) } as unknown as Cookies;
}

beforeAll(async () => {
  enterOrg(DEFAULT_ORG_ID);
  await knex.migrate.latest({
    migrationSource: {
      getMigrations: async () => Object.keys(migrations).sort(),
      getMigrationName: (name: string) => name.slice("/migrations/".length),
      getMigration: async (name: string) => migrations[name],
    },
  });
  await seedPermissions(knex);
  await seedRoles(knex);
  await knex("orgs").insert({ id: TENANT_ORG_ID, slug: "tenant", name: "Tenant", status: "ACTIVE", tag_prefix: "t-" });
  await provisionOrgRoles(knex, TENANT_ORG_ID);

  await addUser("superadmin", DEFAULT_ORG_ID, true);
  await addUser("defaultAdmin", DEFAULT_ORG_ID, false);
  await addUser("tenantAdmin", TENANT_ORG_ID, false);
});

afterAll(async () => {
  await knex.destroy();
});

describe("storeSiteData", () => {
  it.each(["tenantAdmin", "defaultAdmin"] as const)("refuses auditRetentionDays from %s", async (caller) => {
    const before = await rowAt("auditRetentionDays", INSTANCE_ORG_ID);

    const { status, body } = await call(caller, "storeSiteData", { auditRetentionDays: "1" });

    expect(status, JSON.stringify(body)).toBe(403);
    expect(body.error).toBe(INSTANCE_REFUSAL);
    expect(await rowAt("auditRetentionDays", INSTANCE_ORG_ID)).toBe(before);
  });

  it("writes nothing from a payload that mixes an instance key with an org key", async () => {
    const policy = JSON.stringify({ enabled: true, retentionDays: 7 });

    const { status, body } = await call("tenantAdmin", "storeSiteData", {
      siteName: "Mixed",
      dataRetentionPolicy: policy,
    });

    expect(status, JSON.stringify(body)).toBe(403);
    expect(body.error).toBe(INSTANCE_REFUSAL);
    expect(await rowAt("siteName", TENANT_ORG_ID)).toBeUndefined();
    expect(await rowAt("dataRetentionPolicy", INSTANCE_ORG_ID)).not.toBe(policy);
  });

  it("still saves an org's own settings into that org", async () => {
    const { status, body } = await call("tenantAdmin", "storeSiteData", { siteName: "Tenant status" });

    expect(status, JSON.stringify(body)).toBe(200);
    expect(await rowAt("siteName", TENANT_ORG_ID)).toBe("Tenant status");
    expect(await rowAt("siteName", INSTANCE_ORG_ID)).not.toBe("Tenant status");
  });

  it("lets the instance superadmin set an instance key, at org 0", async () => {
    const { status, body } = await call("superadmin", "storeSiteData", { auditRetentionDays: "400" });

    expect(status, JSON.stringify(body)).toBe(200);
    expect(await rowAt("auditRetentionDays", INSTANCE_ORG_ID)).toBe("400");
  });
});

describe("setMfaPolicy", () => {
  it.each(["tenantAdmin", "defaultAdmin"] as const)("refuses %s", async (caller) => {
    const before = await rowAt("mfaPolicy", INSTANCE_ORG_ID);

    const { status, body } = await call(caller, "setMfaPolicy", { policy: "none" });

    expect(status, JSON.stringify(body)).toBe(403);
    expect(body.error).toBe(SUPERADMIN_REFUSAL);
    expect(await rowAt("mfaPolicy", INSTANCE_ORG_ID)).toBe(before);
  });

  it("lets the instance superadmin set it", async () => {
    const { status, body } = await call("superadmin", "setMfaPolicy", { policy: "none" });

    expect(status, JSON.stringify(body)).toBe(200);
    expect(await rowAt("mfaPolicy", INSTANCE_ORG_ID)).toBe("none");
  });
});

describe("setEventConsumerMode", () => {
  it.each(["tenantAdmin", "defaultAdmin"] as const)("refuses %s", async (caller) => {
    const before = await rowAt("eventBusConsumers", INSTANCE_ORG_ID);

    const { status, body } = await call(caller, "setEventConsumerMode", { name: "subscribers", mode: "off" });

    expect(status, JSON.stringify(body)).toBe(403);
    expect(body.error).toBe(SUPERADMIN_REFUSAL);
    expect(await rowAt("eventBusConsumers", INSTANCE_ORG_ID)).toBe(before);
  });

  it("lets the instance superadmin change a mode", async () => {
    const { status, body } = await call("superadmin", "setEventConsumerMode", { name: "subscribers", mode: "off" });

    expect(status, JSON.stringify(body)).toBe(200);
    expect(JSON.parse((await rowAt("eventBusConsumers", INSTANCE_ORG_ID))!)).toMatchObject({ subscribers: "off" });
  });
});

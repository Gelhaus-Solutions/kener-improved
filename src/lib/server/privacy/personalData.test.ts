import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// I5: a subject access export, everything held about one email address.

vi.mock("$lib/server/db/db", async () => {
  const { default: DbImpl } = await import("$lib/server/db/dbimpl");
  return {
    default: new DbImpl({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true }),
  };
});

import db from "$lib/server/db/db";
import { ORG_ACTION_PERMISSION_MAP } from "$lib/orgPerms";
import { runAcrossOrgs } from "$lib/server/db/orgContext";
import { GetPersonalData, ShapePersonalData, WITHHELD, type PersonalDataExport } from "./personalData";
import action from "../manage/actions/instance/getPersonalData";
import type { PersonalDataRows } from "../db/repositories/privacy";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = (db as unknown as { knex: Knex }).knex;

type Row = Record<string, unknown>;

/** Inserts `values`, filling every other NOT NULL column without a default. */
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

let exported: PersonalDataExport;
const SECRETS = [
  "secret-hash",
  "enc:totp-secret",
  "recovery-hash",
  "key-hash",
  "session-token",
  "invite-token",
  "654321",
  "viewer-code-hash",
  "viewer-session-id",
];

beforeAll(async () => {
  await knex.migrate.latest({
    migrationSource: {
      getMigrations: async () => Object.keys(migrations).sort(),
      getMigrationName: (name: string) => name.slice("/migrations/".length),
      getMigration: async (name: string) => migrations[name],
    },
  });
  const role = (await knex("roles").first("id")) as { id: string };

  await fill("users", { id: 7, email: "Ops@Example.com", name: "Ops", password_hash: "secret-hash" });
  await fill("users", { id: 8, email: "other@example.com", name: "Other", password_hash: "x" });
  await fill("org_members", { org_id: 1, user_id: 7 });
  await fill("users_roles", { roles_id: role.id, users_id: 7, org_id: 1 });
  await fill("sessions", {
    id: "session-token",
    user_id: 7,
    issued_at: 1,
    last_seen_at: 2,
    expires_at: 3,
    ip: "198.51.100.4",
    user_agent: "Firefox",
  });
  await fill("user_mfa_totp", { user_id: 7, secret_enc: "enc:totp-secret", confirmed_at: 5 });
  await fill("user_mfa_recovery_codes", { user_id: 7, code_hash: "recovery-hash", used_at: 9 });
  await fill("user_mfa_recovery_codes", { user_id: 7, code_hash: "recovery-hash-2", used_at: null });
  await fill("api_keys", {
    org_id: 1,
    name: "CI",
    hashed_key: "key-hash",
    masked_key: "kener_****c0de",
    created_by: 7,
  });
  await fill("invitations", { org_id: 1, invitation_token: "invite-token", invited_user_id: 8, invited_by_user_id: 7 });
  await fill("audit_log", {
    org_id: 1,
    ts: 10,
    actor_type: "user",
    actor_id: "7",
    action: "createMonitor",
    outcome: "ok",
  });
  await fill("audit_log", {
    org_id: 1,
    ts: 11,
    actor_type: "user",
    actor_id: "8",
    action: "updateUser",
    target_type: "user",
    target_id: "7",
    outcome: "ok",
  });
  await fill("audit_log", {
    org_id: 1,
    ts: 12,
    actor_type: "user",
    actor_id: "8",
    action: "createPage",
    outcome: "ok",
  });
  await fill("incidents", { org_id: 1, title: "API down", start_date_time: 100, acknowledged_by_user_id: 7 });

  const subscriber = await fill("subscriber_users", {
    org_id: 1,
    email: "ops@example.com",
    status: "ACTIVE",
    verification_code: "654321",
  });
  const method = await fill("subscriber_methods", {
    org_id: 1,
    subscriber_user_id: subscriber,
    method_type: "email",
    method_value: "ops@example.com",
  });
  await fill("subscriber_subscriptions", { org_id: 1, subscriber_user_id: subscriber, subscriber_method_id: method });
  await fill("user_subscriptions_v2", { org_id: 1, subscriber_user_id: subscriber, subscriber_method_id: method });
  await fill("event_deliveries", {
    org_id: 1,
    event_id: "01J0000000000000000000000A",
    consumer: "subscribers",
    target_type: "subscriber_method",
    target_id: String(method),
    status: "DELIVERED",
  });
  const other = await fill("subscriber_users", { org_id: 1, email: "other@example.com", status: "ACTIVE" });
  await fill("subscriber_methods", {
    org_id: 1,
    subscriber_user_id: other,
    method_type: "email",
    method_value: "other@example.com",
  });

  // Another subscriber's extra email method that sends to this address.
  await fill("subscriber_methods", {
    org_id: 1,
    subscriber_user_id: other,
    method_type: "email",
    method_value: "OPS@example.com",
  });

  // KENER-63: the same address as a reader of a private page.
  const page = await fill("pages", { org_id: 1, page_path: "private-ops", page_title: "Ops", page_header: "Ops" });
  const viewer = await fill("page_viewers", {
    org_id: 1,
    email: "ops@example.com",
    name: "Ops reader",
    login_code_hash: "viewer-code-hash",
  });
  await fill("page_viewers", { org_id: 1, email: "other@example.com", name: "Not them" });
  await fill("page_viewer_pages", { org_id: 1, viewer_id: viewer, page_id: page });
  await fill("viewer_sessions", {
    id: "viewer-session-id",
    org_id: 1,
    viewer_id: viewer,
    issued_at: 1,
    last_seen_at: 2,
    expires_at: 3,
    ip: "198.51.100.9",
  });

  exported = await GetPersonalData("  OPS@example.com ");
});

afterAll(async () => {
  await knex.destroy();
});

describe("GetPersonalData", () => {
  it("finds the admin account by its address in any case, with what hangs off it", () => {
    expect(exported.admin_accounts).toHaveLength(1);
    const [admin] = exported.admin_accounts;
    expect(admin.account).toMatchObject({ id: 7, email: "Ops@Example.com", name: "Ops" });
    expect(admin.org_memberships).toEqual([expect.objectContaining({ org_id: 1, user_id: 7 })]);
    expect(admin.roles).toHaveLength(1);
    expect(admin.sessions).toEqual([expect.objectContaining({ ip: "198.51.100.4", user_agent: "Firefox" })]);
    expect(admin.two_factor).toEqual({
      totp: expect.objectContaining({ user_id: 7, confirmed_at: 5 }),
      recovery_codes: { total: 2, used: 1 },
    });
    expect(admin.api_keys_created).toEqual([expect.objectContaining({ name: "CI", masked_key: "kener_****c0de" })]);
    expect(admin.invitations).toEqual([expect.objectContaining({ invited_by_user_id: 7 })]);
    expect(admin.incidents_acknowledged).toEqual([expect.objectContaining({ title: "API down" })]);
    expect(admin.audit.actions.map((a) => a.action)).toEqual(["createMonitor"]);
    expect(admin.audit.about.map((a) => a.action)).toEqual(["updateUser"]);
  });

  it("finds the subscriber, its methods, subscriptions and the messages sent to it", () => {
    expect(exported.subscriptions).toHaveLength(2);
    const [entry] = exported.subscriptions;
    expect(entry.subscriber).toMatchObject({ email: "ops@example.com", status: "ACTIVE" });
    expect(entry.methods).toEqual([expect.objectContaining({ method_type: "email", method_value: "ops@example.com" })]);
    expect(entry.subscriptions).toHaveLength(1);
    expect(entry.legacy_subscriptions).toHaveLength(1);
    expect(entry.deliveries).toEqual([expect.objectContaining({ consumer: "subscribers", status: "DELIVERED" })]);
  });

  it("finds an email method by its address alone, under someone else's subscriber record", () => {
    expect(exported.subscriptions[1]).toEqual({
      subscriber: null,
      methods: [expect.objectContaining({ method_value: "OPS@example.com" })],
      subscriptions: [],
      legacy_subscriptions: [],
      deliveries: [],
    });
  });

  it("finds the page viewer by its address, with its pages and sessions", () => {
    expect(exported.page_viewers).toHaveLength(1);
    const [entry] = exported.page_viewers;
    expect(entry.viewer).toMatchObject({ email: "ops@example.com", name: "Ops reader", status: "ACTIVE" });
    expect(entry.viewer).not.toHaveProperty("login_code_hash");
    expect(entry.pages).toHaveLength(1);
    expect(entry.sessions).toEqual([expect.objectContaining({ ip: "198.51.100.9", issued_at: 1 })]);
    expect(entry.sessions[0]).not.toHaveProperty("id");
  });

  it("hands out no secret, names what it withholds, and nothing about anyone else", () => {
    const text = JSON.stringify(exported);
    for (const secret of SECRETS) expect([secret, text.includes(secret)]).toEqual([secret, false]);
    expect(text).not.toContain("password_hash");
    expect(text).not.toContain("other@example.com");
    expect(text).not.toContain("createPage");
    expect(exported.withheld).toEqual(WITHHELD);
    expect(exported.email).toBe("OPS@example.com");
  });
});

describe("getPersonalDataRows", () => {
  it("reads only the audit rows by and about the account, not the whole log", async () => {
    const rows = await runAcrossOrgs(() => db.getPersonalDataRows("ops@example.com"));
    expect(rows.auditByUser.map((a) => a.action)).toEqual(["createMonitor"]);
    expect(rows.auditAboutUser.map((a) => a.action)).toEqual(["updateUser"]);
  });
});

describe("ShapePersonalData", () => {
  it("keeps an email method whose subscriber record is gone, with its deliveries", () => {
    const empty: PersonalDataRows = {
      users: [],
      orgMemberships: [],
      roles: [],
      sessions: [],
      totp: [],
      recoveryCodes: [],
      apiKeys: [],
      invitations: [],
      auditByUser: [],
      auditAboutUser: [],
      incidentsAcknowledged: [],
      subscribers: [],
      subscriberMethods: [{ id: 4, subscriber_user_id: 99, method_type: "email", method_value: "a@b.c" }],
      subscriptions: [],
      legacySubscriptions: [],
      deliveries: [
        { id: 1, target_id: "4" },
        { id: 2, target_id: "5" },
      ],
    };
    expect(ShapePersonalData("a@b.c", empty, 1).subscriptions).toEqual([
      {
        subscriber: null,
        methods: [expect.objectContaining({ id: 4 })],
        subscriptions: [],
        legacy_subscriptions: [],
        deliveries: [{ id: 1, target_id: "4" }],
      },
    ]);
  });
});

describe("getPersonalData", () => {
  it("is the instance owner's alone, and needs an address", () => {
    expect(action).toMatchObject({ action: "getPersonalData", permission: null, superadmin: true });
    expect(ORG_ACTION_PERMISSION_MAP).toHaveProperty("getPersonalData", null);
    expect(() => action.schema({ email: "nope" })).toThrow(/email address is required/);
    expect(action.schema({ email: " a@b.c " })).toEqual({ email: "a@b.c" });
  });
});

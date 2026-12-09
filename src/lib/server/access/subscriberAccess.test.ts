import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// KENER-63: subscribers hear of what an anonymous reader may read.
//
// Fixture, one org:
//   home ""     PUBLIC   api, shared
//   "members"   VIEWERS  billing ("Billing DB"), shared
//   everyone@   subscribed to all incidents
//   members@    subscribed to the members page only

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
const { subscriberQueue } = vi.hoisted(() => ({ subscriberQueue: { push: vi.fn() } }));
vi.mock("$lib/server/queues/subscriberQueue", () => ({ default: subscriberQueue }));

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { InvalidateSiteDataCache } from "$lib/server/cache/siteDataCache";
import { seed as seedSiteData } from "../../../../seeds/site_data";
import { RunAsReader } from "./readerAccess";
import { SetPageAccess } from "./pageAccessAdmin";
import { GenerateTokenWithExpiry } from "../controllers/commonController";
import {
  GetLabelledScopes,
  ResolveRecipients,
  UpdateSubscriberScope,
} from "../controllers/userSubscriptionsController";
import { GetScopeOptionsForPage } from "../controllers/subscriptionScopeOptions";
import { AddIncidentComment } from "../controllers/incidentController";
import { CreateMaintenanceEventWithNotification } from "../controllers/maintenanceController";
import { resolveRecipients as reportRecipients } from "../reports/reportDelivery";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const NOW = Math.floor(Date.now() / 1000);

let home = 0;
let members = 0;
let token = "";
let membersMethod = 0;
let membersToken = "";

async function tokenFor(methodId: number): Promise<string> {
  const method = await knex("subscriber_methods").where({ id: methodId }).first();
  return GenerateTokenWithExpiry(
    {
      subscriber_user_id: method.subscriber_user_id,
      subscriber_method_id: methodId,
      email: method.method_value,
      type: "subscriber",
    },
    "1h",
  );
}

async function subscriber(email: string, scope_type: string, scope_id: string): Promise<number> {
  const [userId] = await knex("subscriber_users").insert({ email, status: "ACTIVE" });
  const [methodId] = await knex("subscriber_methods").insert({
    subscriber_user_id: userId,
    method_type: "email",
    method_value: email,
    status: "ACTIVE",
  });
  await knex("subscriber_subscriptions").insert({
    subscriber_user_id: userId,
    subscriber_method_id: methodId,
    scope_type,
    scope_id,
    event_class: "incidents",
    min_severity: "ANY",
    status: "ACTIVE",
  });
  return methodId;
}

const recipients = async (component_tags: string[], is_global = false) =>
  (await ResolveRecipients({ event_class: "incidents", component_tags, severity: "MAJOR", is_global }))
    .map((r) => r.email)
    .sort();

beforeAll(async () => {
  enterOrg(DEFAULT_ORG_ID);
  await knex.migrate.latest({
    migrationSource: {
      getMigrations: async () => Object.keys(migrations).sort(),
      getMigrationName: (name: string) => name.slice("/migrations/".length),
      getMigration: async (name: string) => migrations[name],
    },
  });
  await knex("site_data").del();
  await seedSiteData(knex);
  // The created email is off by default.
  await knex("site_data").where({ key: "globalMaintenanceNotificationSettings" }).del();
  await knex("site_data").insert({
    key: "globalMaintenanceNotificationSettings",
    value: JSON.stringify({
      event_types: { created: true, ended: true, reminder: true, started: true },
      reminder_buffer_hours: 1,
    }),
    data_type: "object",
  });
  await InvalidateSiteDataCache();
  await knex("pages").del();

  const monitor = { status: "ACTIVE", is_hidden: "NO", monitor_type: "NONE", type_data: "{}", cron: "* * * * *" };
  await knex("monitors").insert([
    { ...monitor, tag: "api", slug: "api", name: "Public API" },
    { ...monitor, tag: "billing", slug: "billing", name: "Billing DB" },
    { ...monitor, tag: "shared", slug: "shared", name: "Shared" },
  ]);
  [home] = await knex("pages").insert({ page_path: "", page_title: "Home", page_header: "Home" });
  [members] = await knex("pages").insert({ page_path: "members", page_title: "Members", page_header: "M" });
  await knex("pages_monitors").insert([
    { page_id: home, monitor_tag: "api" },
    { page_id: home, monitor_tag: "shared" },
    { page_id: members, monitor_tag: "billing" },
    { page_id: members, monitor_tag: "shared" },
  ]);
  await SetPageAccess({ id: members, visibility: "VIEWERS" });

  token = await tokenFor(await subscriber("everyone@example.com", "ALL", ""));
  membersMethod = await subscriber("members@example.com", "PAGE", String(members));
  membersToken = await tokenFor(membersMethod);
});

beforeEach(() => subscriberQueue.push.mockClear());

afterAll(async () => {
  await knex.destroy();
});

describe("who an event reaches", () => {
  it("reaches nobody when it touches only monitors on private pages", async () => {
    expect(await recipients(["billing"])).toEqual([]);
    expect(await recipients(["api", "billing"])).toEqual(["everyone@example.com"]);
  });

  it("never matches a subscription to a private page, even for a monitor also on a public one", async () => {
    expect(await recipients(["shared"])).toEqual(["everyone@example.com"]);
  });

  it("still reaches every subscriber for a global incident, which every page shows", async () => {
    expect(await recipients(["billing"], true)).toEqual(["everyone@example.com", "members@example.com"]);
  });
});

describe("what a subscriber may scope to", () => {
  it("refuses a private page and a monitor only on private pages", async () => {
    for (const [scope_type, scope_id] of [
      ["PAGE", String(members)],
      ["COMPONENT", "billing"],
    ] as const) {
      const result = await UpdateSubscriberScope(token, { event_class: "incidents", scope_type, scope_id });
      expect(result.success, scope_type).toBe(false);
    }
    const stored = await knex("subscriber_subscriptions").where({ scope_type: "COMPONENT", scope_id: "billing" });
    expect(stored).toEqual([]);
  });

  it("refuses a new private scope sent switched off, which switching the class on would revive", async () => {
    for (const [scope_type, scope_id] of [
      ["PAGE", String(members)],
      ["COMPONENT", "billing"],
    ] as const) {
      const result = await UpdateSubscriberScope(token, {
        event_class: "incidents",
        scope_type,
        scope_id,
        enabled: false,
      });
      expect(result.success, scope_type).toBe(false);
    }
    const everyone = await knex("subscriber_methods").where({ method_value: "everyone@example.com" }).first();
    const stored = await knex("subscriber_subscriptions")
      .where({ subscriber_method_id: everyone.id })
      .whereNot({ scope_type: "ALL" });
    expect(stored).toEqual([]);
  });

  it("takes a public monitor, and lets a private scope stored earlier be switched off", async () => {
    expect(
      (await UpdateSubscriberScope(token, { event_class: "incidents", scope_type: "COMPONENT", scope_id: "api" }))
        .success,
    ).toBe(true);
    const off = await UpdateSubscriberScope(membersToken, {
      event_class: "incidents",
      scope_type: "PAGE",
      scope_id: String(members),
      enabled: false,
    });
    expect(off.success).toBe(true);
    const row = await knex("subscriber_subscriptions")
      .where({ subscriber_method_id: membersMethod, scope_type: "PAGE", scope_id: String(members) })
      .first();
    expect(row.status).toBe("INACTIVE");
    await knex("subscriber_subscriptions").where({ id: row.id }).update({ status: "ACTIVE" });
  });

  it("names no private page or monitor in the preferences, and keeps their rows removable", async () => {
    const members_ = await knex("subscriber_users").where({ email: "members@example.com" }).first();
    const row = { subscriber_user_id: members_.id, subscriber_method_id: membersMethod, event_class: "incidents" };
    await knex("subscriber_subscriptions").insert([
      { ...row, scope_type: "PAGE", scope_id: String(home), min_severity: "ANY", status: "ACTIVE" },
      { ...row, scope_type: "COMPONENT", scope_id: "billing", min_severity: "ANY", status: "ACTIVE" },
      { ...row, scope_type: "COMPONENT", scope_id: "api", min_severity: "ANY", status: "ACTIVE" },
    ]);
    const labels = Object.fromEntries(
      (await GetLabelledScopes(membersMethod)).map((s) => [`${s.scope_type}:${s.scope_id}`, s.label]),
    );
    expect(labels).toEqual({
      [`PAGE:${members}`]: String(members),
      [`PAGE:${home}`]: "Home",
      "COMPONENT:billing": "billing",
      "COMPONENT:api": "Public API",
    });
  });

  it("offers no scope on a private page, even to an admin reading it", async () => {
    const options = await RunAsReader(
      { cookies: { get: () => undefined, getAll: () => [] } as never, address: null, isAdmin: async () => true },
      () => GetScopeOptionsForPage("members"),
    );
    expect(options).toEqual({ page: null, components: [] });
  });
});

describe("the emails", () => {
  it("sends a scheduled report to no subscriber of a private page", async () => {
    const schedule = { recipients: JSON.stringify(["ops@example.com"]), recipient_page_ids: JSON.stringify([members]) };
    expect(await reportRecipients(schedule as never)).toEqual(["ops@example.com"]);
  });

  it("sends no update of an incident only on private pages", async () => {
    const [id] = await knex("incidents").insert({
      title: "Billing outage",
      start_date_time: NOW - 60,
      is_global: "NO",
    });
    await knex("incident_monitors").insert({ incident_id: id, monitor_tag: "billing", monitor_impact: "DOWN" });
    await AddIncidentComment(id, "Looking into it", "INVESTIGATING", NOW);
    expect(subscriberQueue.push).not.toHaveBeenCalled();
  });

  it("sends a global maintenance without naming the private monitor", async () => {
    const [id] = await knex("maintenances").insert({
      title: "Wide maintenance",
      start_date_time: NOW + 7200,
      rrule: "FREQ=DAILY;COUNT=1",
      duration_seconds: 600,
      is_global: "YES",
    });
    await knex("maintenance_monitors").insert([
      { maintenance_id: id, monitor_tag: "api" },
      { maintenance_id: id, monitor_tag: "billing" },
    ]);
    await CreateMaintenanceEventWithNotification(id, NOW + 7200, NOW + 7800, "Wide maintenance", null);
    expect(subscriberQueue.push).toHaveBeenCalledOnce();
    const email = JSON.stringify(subscriberQueue.push.mock.calls[0][0]);
    expect(email).toContain("Public API");
    expect(email).not.toContain("Billing DB");
  });
});

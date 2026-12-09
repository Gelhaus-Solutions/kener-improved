import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// KENER-63: the public incident and maintenance lists name no monitor the
// reader may not read, whatever tags the request asks for.
//
// Fixture, one org:
//   home ""     PUBLIC   api, stack (a GROUP of api and billing)
//   "members"   VIEWERS  billing ("Billing DB")
//   "Billing outage"   incident on billing only
//   "Everything down"  global incident naming api and billing
//   "Wide maintenance" global maintenance naming api and billing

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
const admin = vi.hoisted(() => ({ signedIn: false }));
vi.mock("$lib/server/controllers/userController", async (original) => ({
  ...(await original<typeof import("$lib/server/controllers/userController")>()),
  GetLoggedInSession: async () => (admin.signedIn ? ({ id: 1 } as never) : null),
  CanSeeHiddenMonitors: async (user: unknown) => !!user,
}));

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { seed as seedSiteData } from "../../../../seeds/site_data";
import { RunAsReader } from "./readerAccess";
import { SetPageAccess } from "./pageAccessAdmin";
import notifications from "../api-server/notifications/get";
import eventsByMonth from "../api-server/events-by-month/post";
import { renderRssFeedResponse } from "../rss";
import { GetPageDashboardData } from "../controllers/dashboardController";
import { GetLayoutServerData } from "../controllers/layoutController";
import { load as liveEmbedLoad } from "../../../routes/(embed)/embed/events/live/+page.server";
import type { APIServerRequest } from "../types/api-server";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const NOW = Math.floor(Date.now() / 1000);
const anonymousCookies = { get: () => undefined, getAll: () => [] };

function asReader<T>(fn: () => Promise<T>, isAdmin = false): Promise<T> {
  admin.signedIn = isAdmin;
  return RunAsReader({ cookies: anonymousCookies as never, address: null, isAdmin: async () => isAdmin }, fn);
}

function apiRequest(query: Record<string, string>, body?: unknown): APIServerRequest {
  return {
    action: "",
    query: new URLSearchParams(query),
    cookies: anonymousCookies as never,
    headers: new Headers(),
    body,
  };
}

const namesBilling = (data: unknown) => /billing|Billing DB/.test(JSON.stringify(data));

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
  await knex("pages").del();

  const monitor = { status: "ACTIVE", is_hidden: "NO", cron: "* * * * *" };
  await knex("monitors").insert([
    { ...monitor, tag: "api", slug: "api", name: "Public API", monitor_type: "NONE", type_data: "{}" },
    { ...monitor, tag: "billing", slug: "billing", name: "Billing DB", monitor_type: "NONE", type_data: "{}" },
    {
      ...monitor,
      tag: "stack",
      slug: "stack",
      name: "Stack",
      monitor_type: "GROUP",
      type_data: JSON.stringify({
        monitors: [{ tag: "api" }, { tag: "billing" }],
        executionDelay: 0,
        latencyCalculation: "AVG",
      }),
    },
  ]);
  const [home] = await knex("pages").insert({ page_path: "", page_title: "Home", page_header: "Home" });
  const [members] = await knex("pages").insert({ page_path: "members", page_title: "Members", page_header: "M" });
  await knex("pages_monitors").insert([
    { page_id: home, monitor_tag: "api" },
    { page_id: home, monitor_tag: "stack" },
    { page_id: members, monitor_tag: "billing" },
  ]);
  await SetPageAccess({ id: members, visibility: "VIEWERS" });

  const incident = { start_date_time: NOW - 600, status: "OPEN", state: "INVESTIGATING", incident_type: "INCIDENT" };
  const [outage] = await knex("incidents").insert({ ...incident, title: "Billing outage", is_global: "NO" });
  await knex("incident_monitors").insert({ incident_id: outage, monitor_tag: "billing", monitor_impact: "DOWN" });
  const [global] = await knex("incidents").insert({ ...incident, title: "Everything down", is_global: "YES" });
  await knex("incident_monitors").insert([
    { incident_id: global, monitor_tag: "api", monitor_impact: "DOWN" },
    { incident_id: global, monitor_tag: "billing", monitor_impact: "DOWN" },
  ]);
  const [maintenance] = await knex("maintenances").insert({
    title: "Wide maintenance",
    start_date_time: NOW - 600,
    rrule: "FREQ=DAILY;COUNT=1",
    duration_seconds: 1200,
    is_global: "YES",
  });
  await knex("maintenance_monitors").insert([
    { maintenance_id: maintenance, monitor_tag: "api" },
    { maintenance_id: maintenance, monitor_tag: "billing" },
  ]);
  await knex("maintenances_events").insert({
    maintenance_id: maintenance,
    start_date_time: NOW - 600,
    end_date_time: NOW + 600,
    status: "ONGOING",
  });
});

afterAll(async () => {
  await knex.destroy();
});

describe("the notifications API", () => {
  const titles = (body: { notifications: { eventTitle: string }[] }) => body.notifications.map((n) => n.eventTitle);

  it("serves no incident of a monitor only on a closed page, asked for by its tag", async () => {
    const body = await asReader(async () => (await notifications(apiRequest({ tags: "billing" }))).json());
    expect(titles(body)).not.toContain("Billing outage");
  });

  it("still serves the global events, and everything to an admin of the org", async () => {
    const anonymous = await asReader(async () => (await notifications(apiRequest({ tags: "billing" }))).json());
    expect(titles(anonymous)).toEqual(expect.arrayContaining(["Everything down", "Wide maintenance"]));
    const body = await asReader(async () => (await notifications(apiRequest({ tags: "billing" }))).json(), true);
    expect(titles(body)).toContain("Billing outage");
  });
});

describe("other public lists of global events", () => {
  it("the feed and the month view name only readable monitors", async () => {
    const feed = await asReader(async () =>
      (
        await renderRssFeedResponse({
          scope: { type: "page", pagePath: null },
          feedPath: "/rss.xml",
          requestHost: "status.example.com",
          forwardedProto: "https",
        })
      ).text(),
    );
    expect(feed).toContain("Everything down");
    expect(feed).toContain("Public API");
    expect(feed).not.toContain("Billing DB");

    const month = await asReader(async () =>
      (await eventsByMonth(apiRequest({}, { start_ts: NOW - 86400, end_ts: NOW + 86400 }))).json(),
    );
    expect(month.incidents.map((i: { title: string }) => i.title)).toContain("Everything down");
    expect(namesBilling(month)).toBe(false);
  });

  it("the live events embed names only readable monitors", async () => {
    const data = await asReader(
      async () =>
        (await liveEmbedLoad({
          params: {},
          parent: async () => ({}),
          url: new URL("https://status.example.com/embed/events/live?tags=billing"),
        } as never)) as unknown,
    );
    expect(JSON.stringify(data)).toContain("Everything down");
    expect(JSON.stringify(data)).not.toContain("Billing outage");
    expect(namesBilling(data)).toBe(false);
  });

  it("a group on an open page does not name its restricted member", async () => {
    const data = await asReader(async () =>
      GetPageDashboardData("", await GetLayoutServerData(anonymousCookies as never, new Request("http://localhost/"))),
    );
    expect(data?.monitorGroupMembersByTag.stack).toEqual(["api"]);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// D3: the maintenance schedule as a calendar feed.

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

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { InvalidateSiteDataCache } from "$lib/server/cache/siteDataCache";
import { seed as seedSiteData } from "../../../seeds/site_data";
import { BuildCalendar, EscapeIcsText, FoldIcsLine, FormatIcsDate } from "./maintenanceCalendar";
import { GET as siteFeed } from "../../routes/(kener)/maintenances.ics/+server";
import { GET as pageFeed } from "../../routes/(kener)/[page_path]/maintenances.ics/+server";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;

const request = (path: string) =>
  new Request(`https://status.example.com${path}`, {
    headers: { host: "status.example.com", "x-forwarded-proto": "https" },
  });

async function site(): Promise<Response> {
  return siteFeed({ locals: {}, request: request("/maintenances.ics") } as never);
}

async function page(pagePath: string): Promise<Response> {
  return pageFeed({ params: { page_path: pagePath }, request: request(`/${pagePath}/maintenances.ics`) } as never);
}

/** The VEVENTs of a feed, unfolded, each as a map of property name to value. */
function events(ics: string): Array<Record<string, string>> {
  const unfolded = ics.replace(/\r\n /g, "");
  return unfolded
    .split("BEGIN:VEVENT\r\n")
    .slice(1)
    .map((block) =>
      Object.fromEntries(
        block
          .split("END:VEVENT")[0]
          .split("\r\n")
          .filter(Boolean)
          .map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1)]),
      ),
    );
}

async function maintenance(
  title: string,
  events: Array<{ start: number; status?: string }>,
  options: { monitors?: string[]; global?: boolean; status?: string; description?: string } = {},
): Promise<number[]> {
  const [id] = await knex("maintenances").insert({
    title,
    description: options.description ?? null,
    start_date_time: events[0].start,
    rrule: "FREQ=MINUTELY;COUNT=1",
    duration_seconds: 3600,
    status: options.status ?? "ACTIVE",
    is_global: options.global ? "YES" : "NO",
  });
  for (const tag of options.monitors ?? []) {
    await knex("maintenance_monitors").insert({ maintenance_id: id, monitor_tag: tag, monitor_impact: "MAINTENANCE" });
  }
  const ids: number[] = [];
  for (const event of events) {
    const [eventId] = await knex("maintenances_events").insert({
      maintenance_id: id,
      start_date_time: event.start,
      end_date_time: event.start + 3600,
      status: event.status ?? "SCHEDULED",
    });
    ids.push(eventId);
  }
  return ids;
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
  await knex("site_data").del();
  await seedSiteData(knex);
  for (const [tag, hidden] of [
    ["api", "NO"],
    ["web", "NO"],
    ["internal", "YES"],
  ]) {
    await knex("monitors").insert({
      tag,
      slug: tag,
      name: tag.toUpperCase(),
      status: "ACTIVE",
      is_hidden: hidden,
      monitor_type: "NONE",
      type_data: "{}",
      cron: "* * * * *",
    });
  }
  const [pageId] = await knex("pages").insert({ page_path: "api-status", page_title: "API" });
  await knex("pages_monitors").insert({ page_id: pageId, monitor_tag: "api" });
});

beforeEach(async () => {
  await knex("maintenances_events").del();
  await knex("maintenance_monitors").del();
  await knex("maintenances").del();
});

afterAll(async () => {
  await knex.destroy();
});

describe("the iCalendar format", () => {
  it("writes UTC dates", () => {
    expect(FormatIcsDate(Date.UTC(2026, 11, 1, 9, 30, 5) / 1000)).toBe("20261201T093005Z");
  });

  it("escapes text", () => {
    expect(EscapeIcsText("a\\b; c, d\ne")).toBe("a\\\\b\\; c\\, d\\ne");
  });

  it("folds at 75 octets without splitting a character, and unfolds to the same line", () => {
    const line = "DESCRIPTION:" + "Wartung für Zahlungsdienste ✓ ".repeat(8);
    const folded = FoldIcsLine(line);
    for (const physical of folded.split("\r\n")) expect(Buffer.byteLength(physical, "utf8")).toBeLessThanOrEqual(75);
    expect(folded.replace(/\r\n /g, "")).toBe(line);
    expect(folded).not.toContain("�");
  });

  it("ends every line with CRLF", () => {
    const ics = BuildCalendar({ name: "Status maintenance", events: [], now: NOW });
    expect(ics.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n")).toBe(true);
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(ics.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
  });
});

describe("/maintenances.ics", () => {
  it("lists each occurrence with a stable UID, its window and a link", async () => {
    const [first, second] = await maintenance("Database upgrade", [{ start: NOW + DAY }, { start: NOW + 8 * DAY }], {
      monitors: ["api"],
      description: "Writes pause, reads continue.",
    });

    const response = await site();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    const listed = events(await response.text());
    expect(listed.map((e) => e.UID)).toEqual([
      `maintenance-event-${first}@status.example.com`,
      `maintenance-event-${second}@status.example.com`,
    ]);
    expect(listed[0]).toMatchObject({
      SUMMARY: "Database upgrade",
      DTSTART: FormatIcsDate(NOW + DAY),
      DTEND: FormatIcsDate(NOW + DAY + 3600),
      DESCRIPTION: "Writes pause\\, reads continue.\\n\\nAffected: API",
      URL: `https://status.example.com/maintenances/${first}`,
      STATUS: "CONFIRMED",
    });
  });

  it("keeps a cancelled occurrence, and the occurrences of a paused maintenance, as cancelled", async () => {
    const [cancelled] = await maintenance("Network work", [{ start: NOW + DAY, status: "CANCELLED" }], {
      global: true,
    });
    const [paused] = await maintenance("Storage move", [{ start: NOW + 2 * DAY }], {
      global: true,
      status: "INACTIVE",
    });

    const byUid = Object.fromEntries(events(await (await site()).text()).map((e) => [e.UID, e.STATUS]));
    expect(byUid).toEqual({
      [`maintenance-event-${cancelled}@status.example.com`]: "CANCELLED",
      [`maintenance-event-${paused}@status.example.com`]: "CANCELLED",
    });
  });

  it("leaves out hidden monitors, and occurrences outside its window", async () => {
    await maintenance("Internal only", [{ start: NOW + DAY }], { monitors: ["internal"] });
    await maintenance("Long ago", [{ start: NOW - 200 * DAY }], { global: true });
    const [mixed] = await maintenance("Mixed", [{ start: NOW + DAY }], { monitors: ["internal", "web"] });

    const listed = events(await (await site()).text());
    expect(listed.map((e) => e.SUMMARY)).toEqual(["Mixed"]);
    expect(listed[0]).toMatchObject({
      UID: `maintenance-event-${mixed}@status.example.com`,
      DESCRIPTION: "Affected: WEB",
    });
  });
});

describe("/maintenances.ics with forceExclusivity on", () => {
  it("is the root page's calendar", async () => {
    const setting = async (forceExclusivity: boolean) => {
      await knex("site_data")
        .where({ key: "globalPageVisibilitySettings" })
        .update({ value: JSON.stringify({ showSwitcher: true, forceExclusivity }) });
      await InvalidateSiteDataCache();
    };
    const [rootId] = await knex("pages").insert({ page_path: "", page_title: "Home" });
    await knex("pages_monitors").insert({ page_id: rootId, monitor_tag: "web" });
    await setting(true);
    try {
      await maintenance("API work", [{ start: NOW + DAY }], { monitors: ["api"] });
      await maintenance("Web work", [{ start: NOW + DAY }], { monitors: ["web"] });

      expect(events(await (await site()).text()).map((e) => e.SUMMARY)).toEqual(["Web work"]);
    } finally {
      await setting(false);
      await knex("pages_monitors").where({ page_id: rootId }).del();
      await knex("pages").where({ id: rootId }).del();
    }
  });
});

describe("/{page_path}/maintenances.ics", () => {
  it("lists only the occurrences that touch the page's monitors, and global ones", async () => {
    await maintenance("API work", [{ start: NOW + DAY }], { monitors: ["api"] });
    await maintenance("Web work", [{ start: NOW + DAY }], { monitors: ["web"] });
    await maintenance("Everything", [{ start: NOW + 2 * DAY }], { global: true });

    expect(events(await (await page("api-status")).text()).map((e) => e.SUMMARY)).toEqual(["API work", "Everything"]);
  });

  it("answers 404 for a page that does not exist", async () => {
    expect((await page("nope")).status).toBe(404);
  });
});

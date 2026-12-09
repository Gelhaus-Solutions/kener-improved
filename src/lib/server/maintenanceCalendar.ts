/**
 * D3. The maintenance schedule as an iCalendar feed (RFC 5545), for calendar
 * subscriptions: `/maintenances.ics` and `/{page_path}/maintenances.ics`.
 *
 * One VEVENT per maintenance event, which is already a concrete occurrence, so
 * no RRULE is emitted. The UID is the event's, so an edited window updates in a
 * subscriber's calendar instead of appearing twice, and a cancelled one (or one
 * whose maintenance is paused) stays in the feed as STATUS:CANCELLED.
 */

import db from "$lib/server/db/db.js";
import GC from "$lib/global-constants.js";
import { GetAllSiteData } from "$lib/server/controllers/siteDataController.js";
import { parseDbTimestamp } from "$lib/server/tool.js";
import { publicBaseUrl } from "./http/publicUrl.js";
import { PageClosedToReader, ReadableTagsOrAll, WithoutRestrictedMonitors } from "./access/readerAccess.js";

export interface CalendarEvent {
  uid: string;
  /** UTC seconds. */
  start: number;
  end: number;
  summary: string;
  description: string;
  url: string;
  cancelled: boolean;
  /** UTC seconds. */
  lastModified: number;
}

export interface BuildCalendarArgs {
  name: string;
  events: CalendarEvent[];
  /** UTC seconds, for DTSTAMP. */
  now: number;
}

/** How far back and ahead the feed reaches. */
export const CALENDAR_PAST_DAYS = 90;
export const CALENDAR_FUTURE_DAYS = 365;

const CRLF = "\r\n";

/** RFC 5545 3.3.5, UTC form: 20261201T093000Z. */
export function FormatIcsDate(seconds: number): string {
  return new Date(seconds * 1000)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}

/** RFC 5545 3.3.11: backslash, semicolon, comma and newlines escaped. */
export function EscapeIcsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");
}

/** RFC 5545 3.1: lines over 75 octets continue on the next, after one space, never inside a UTF-8 character. */
export function FoldIcsLine(line: string): string {
  const parts: string[] = [];
  let current = "";
  let octets = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char, "utf8");
    // The first line holds 75 octets; a continuation's leading space counts toward its 75.
    if (octets + size > (parts.length === 0 ? 75 : 74)) {
      parts.push(current);
      current = "";
      octets = 0;
    }
    current += char;
    octets += size;
  }
  parts.push(current);
  return parts.join(CRLF + " ");
}

export function BuildCalendar(args: BuildCalendarArgs): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Kener//Maintenance calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${EscapeIcsText(args.name)}`,
    // RFC 7986, and the older name some clients still read.
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
    "X-PUBLISHED-TTL:PT1H",
  ];
  for (const event of args.events) {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${EscapeIcsText(event.uid)}`,
      `DTSTAMP:${FormatIcsDate(args.now)}`,
      `DTSTART:${FormatIcsDate(event.start)}`,
      `DTEND:${FormatIcsDate(event.end)}`,
      `SUMMARY:${EscapeIcsText(event.summary)}`,
    );
    if (event.description) lines.push(`DESCRIPTION:${EscapeIcsText(event.description)}`);
    lines.push(
      `URL:${event.url}`,
      `STATUS:${event.cancelled ? "CANCELLED" : "CONFIRMED"}`,
      `LAST-MODIFIED:${FormatIcsDate(event.lastModified)}`,
      "TRANSP:TRANSPARENT",
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return lines.map(FoldIcsLine).join(CRLF) + CRLF;
}

function joinUrl(origin: string, ...paths: string[]): string {
  const path = paths
    .map((p) => p.trim().replace(/^\/+|\/+$/g, ""))
    .filter((p) => p.length > 0)
    .map((p) => "/" + p)
    .join("");
  return origin.replace(/\/+$/, "") + path;
}

function toSeconds(value: unknown, fallback: number): number {
  try {
    const ms = parseDbTimestamp(value as string).getTime();
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : fallback;
  } catch {
    return fallback;
  }
}

export interface RenderMaintenanceCalendarArgs {
  /** A page's path, or null for the site's feed (the page bound to the host, if any). */
  pagePath: string | null;
  requestHost?: string | null;
  forwardedProto?: string | null;
}

/** Scoped like the RSS feed: a page's monitors, or every visible monitor on a shared host. */
export async function RenderMaintenanceCalendar(args: RenderMaintenanceCalendarArgs): Promise<Response> {
  const siteData = await GetAllSiteData();
  const siteURL = publicBaseUrl({
    requestHost: args.requestHost,
    forwardedProto: args.forwardedProto,
    siteURL: siteData.siteURL,
  });
  if (!siteURL) return new Response("Not found", { status: 404 });
  const basePath = process.env.KENER_BASE_PATH || "";

  let pagePath = args.pagePath;
  if (!!siteData.globalPageVisibilitySettings?.forceExclusivity && pagePath === null) pagePath = "";
  let monitorTags: string[] | undefined;
  if (pagePath !== null) {
    const page = await db.getPageByPath(pagePath);
    if (!page) return new Response("Not found", { status: 404 });
    if (await PageClosedToReader(pagePath)) return new Response("Unauthorized", { status: 401 });
    monitorTags = (await db.getActivePageMonitors(page.id)).map((m) => m.monitor_tag);
  }
  // KENER-63: without a page this is every monitor, less those only on pages closed to the reader.
  monitorTags = await ReadableTagsOrAll(monitorTags);

  const now = Math.floor(Date.now() / 1000);
  const rows = await WithoutRestrictedMonitors(
    await db.getMaintenanceCalendarEvents(
      now - CALENDAR_PAST_DAYS * 86400,
      now + CALENDAR_FUTURE_DAYS * 86400,
      monitorTags,
    ),
  );
  const host = new URL(siteURL).host;
  const events: CalendarEvent[] = rows
    .sort((a, b) => a.start_date_time - b.start_date_time)
    .map((row) => {
      const names = row.monitors.map((m) => m.monitor_name).filter(Boolean);
      const affected = row.is_global === "YES" || names.length === 0 ? "" : `Affected: ${names.join(", ")}`;
      return {
        uid: `maintenance-event-${row.id}@${host}`,
        start: row.start_date_time,
        end: row.end_date_time,
        summary: row.title,
        description: [row.description ?? "", affected].filter((part) => part.trim() !== "").join("\n\n"),
        url: joinUrl(siteURL, basePath, `/maintenances/${row.id}`),
        cancelled: row.status === GC.CANCELLED || row.maintenance_status === "INACTIVE",
        lastModified: toSeconds(row.updated_at, now),
      };
    });

  const name = `${siteData.siteName || "Status"} maintenance`;
  return new Response(BuildCalendar({ name, events, now }), {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Cache-Control": "public, max-age=900",
    },
  });
}

import db from "../db/db.js";
import type { DbTimestamp, SubscriptionMethodType } from "../types/db.js";
import { toCsv } from "./csv.js";

// E3: the subscriber list as an operator works with it, and as a file.

export interface SubscriberListFilter {
  search?: string;
  method_type?: SubscriptionMethodType;
  /** A method status, or omitted for every status. */
  status?: string;
  source?: string;
}

export interface SubscriberListRecord {
  user_id: number;
  method_id: number;
  email: string;
  method_type: SubscriptionMethodType;
  /** What the channel delivers to. A webhook's URL is not returned; see `describeAddress`. */
  address: string;
  status: string;
  confirmed_at: DbTimestamp | null;
  source: string;
  lawful_basis: string | null;
  added_by: string | null;
  bounce_count: number;
  bounced_at: DbTimestamp | null;
  bounce_reason: string | null;
  incidents_enabled: boolean;
  maintenances_enabled: boolean;
  created_at: DbTimestamp;
}

/**
 * What to show or write for a method's value.
 *
 * A webhook URL is frequently a secret in its own right (a Slack or Discord
 * incoming-webhook URL is a credential), and the list is read by every role that
 * can see subscribers. The origin identifies the receiver without handing out the
 * path that authorises posting to it.
 */
export function describeAddress(methodType: string, value: string): string {
  if (methodType !== "webhook") return value;
  try {
    return new URL(value).origin;
  } catch {
    return "[invalid URL]";
  }
}

type Row = Record<string, unknown>;

async function shape(rows: Row[]): Promise<SubscriberListRecord[]> {
  const classes = await db.getActiveClassesForMethods(rows.map((r) => Number(r.method_id)));
  return rows.map((r) => {
    const held = classes.get(Number(r.method_id));
    return {
      user_id: Number(r.user_id),
      method_id: Number(r.method_id),
      email: String(r.email),
      method_type: r.method_type as SubscriptionMethodType,
      address: describeAddress(String(r.method_type), String(r.method_value)),
      status: String(r.status),
      confirmed_at: (r.confirmed_at as DbTimestamp | null) ?? null,
      source: String(r.source ?? "self"),
      lawful_basis: (r.lawful_basis as string | null) ?? null,
      added_by: (r.added_by as string | null) ?? null,
      bounce_count: Number(r.bounce_count ?? 0),
      bounced_at: (r.bounced_at as DbTimestamp | null) ?? null,
      bounce_reason: (r.bounce_reason as string | null) ?? null,
      incidents_enabled: held?.has("incidents") === true,
      maintenances_enabled: held?.has("maintenances") === true,
      created_at: r.created_at as DbTimestamp,
    };
  });
}

export async function ListSubscribers(
  filter: SubscriberListFilter,
  page: number,
  limit: number,
): Promise<{ subscribers: SubscriberListRecord[]; total: number; totalPages: number; page: number; limit: number }> {
  const { rows, total } = await db.searchSubscriberMethods({ ...filter, page, limit });
  return { subscribers: await shape(rows), total, totalPages: Math.ceil(total / limit), page, limit };
}

/** Most rows one export will write. A list larger than this wants a database dump, not a spreadsheet. */
export const EXPORT_ROW_CAP = 100_000;
const EXPORT_PAGE = 1000;

export const EXPORT_HEADER = [
  "user_id",
  "method_id",
  "email",
  "channel",
  "address",
  "status",
  "confirmed_at",
  "source",
  "lawful_basis",
  "added_by",
  "incidents",
  "maintenances",
  "created_at",
];

/** The filtered list as CSV, with the row count so the caller can audit how much left. */
export async function ExportSubscribersCsv(
  filter: SubscriberListFilter,
): Promise<{ csv: string; count: number; truncated: boolean }> {
  const lines: unknown[][] = [];
  for (let page = 1; lines.length < EXPORT_ROW_CAP; page++) {
    const { rows } = await db.searchSubscriberMethods({ ...filter, page, limit: EXPORT_PAGE });
    if (rows.length === 0) break;
    for (const r of await shape(rows)) {
      lines.push([
        r.user_id,
        r.method_id,
        r.email,
        r.method_type,
        r.address,
        r.status,
        r.confirmed_at,
        r.source,
        r.lawful_basis,
        r.added_by,
        r.incidents_enabled ? "yes" : "no",
        r.maintenances_enabled ? "yes" : "no",
        r.created_at,
      ]);
    }
    if (rows.length < EXPORT_PAGE) break;
  }
  const truncated = lines.length >= EXPORT_ROW_CAP;
  return {
    csv: toCsv(EXPORT_HEADER, lines.slice(0, EXPORT_ROW_CAP)),
    count: Math.min(lines.length, EXPORT_ROW_CAP),
    truncated,
  };
}

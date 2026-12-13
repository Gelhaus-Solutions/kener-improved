import db from "../db/db.js";
import { UPSTREAM_PROVIDER_KINDS, type UpstreamProviderKind, type UpstreamProviderRecord } from "../types/upstream.js";
import { feedFetchUrl } from "./feeds.js";

/** KENER-73 (B8). The upstream providers an operator configures. */

export class UpstreamProviderError extends Error {
  constructor(
    public status: 400 | 404,
    message: string,
  ) {
    super(message);
  }
}

export interface UpstreamProviderInput {
  name?: unknown;
  kind?: unknown;
  feed_url?: unknown;
  is_active?: unknown;
}

export interface UpstreamProvider {
  id: number;
  name: string;
  kind: UpstreamProviderKind;
  feed_url: string;
  is_active: boolean;
  last_polled_at: number | null;
  last_error: string | null;
  open_incidents: {
    id: number;
    name: string;
    status: string;
    impact: string;
    started_at: number;
    url: string | null;
  }[];
}

type Writable = Pick<UpstreamProviderRecord, "name" | "kind" | "feed_url" | "is_active">;

export function parseUpstreamProviderInput(input: UpstreamProviderInput, base?: Writable): Writable {
  const name = input.name === undefined ? base?.name : input.name;
  if (typeof name !== "string" || name.trim() === "") throw new UpstreamProviderError(400, "name is required");
  if (name.trim().length > 255) throw new UpstreamProviderError(400, "name must be at most 255 characters");

  const kind = input.kind === undefined ? (base?.kind ?? "STATUSPAGE") : input.kind;
  if (typeof kind !== "string" || !(UPSTREAM_PROVIDER_KINDS as readonly string[]).includes(kind)) {
    throw new UpstreamProviderError(400, `kind must be one of: ${UPSTREAM_PROVIDER_KINDS.join(", ")}`);
  }

  const feedUrl = input.feed_url === undefined ? base?.feed_url : input.feed_url;
  if (typeof feedUrl !== "string" || feedUrl.trim() === "")
    throw new UpstreamProviderError(400, "feed_url is required");
  if (feedUrl.trim().length > 2048) throw new UpstreamProviderError(400, "feed_url must be at most 2048 characters");
  let incidentsUrl: string;
  try {
    incidentsUrl = feedFetchUrl(kind as UpstreamProviderKind, feedUrl);
  } catch {
    throw new UpstreamProviderError(400, "feed_url must be an absolute https:// URL");
  }
  if (!incidentsUrl.startsWith("https://")) {
    throw new UpstreamProviderError(400, "feed_url must be an absolute https:// URL");
  }

  let isActive = base?.is_active ?? "YES";
  if (input.is_active !== undefined) {
    if (typeof input.is_active !== "boolean") throw new UpstreamProviderError(400, "is_active must be a boolean");
    isActive = input.is_active ? "YES" : "NO";
  }

  return { name: name.trim(), kind: kind as UpstreamProviderKind, feed_url: feedUrl.trim(), is_active: isActive };
}

async function providerOf(id: number): Promise<UpstreamProviderRecord> {
  const provider = Number.isInteger(id) ? await db.getUpstreamProviderById(id) : undefined;
  if (!provider) throw new UpstreamProviderError(404, `Upstream provider with id '${id}' not found`);
  return provider;
}

async function present(row: UpstreamProviderRecord): Promise<UpstreamProvider> {
  const incidents = await db.getUpstreamIncidents(row.id);
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    feed_url: row.feed_url,
    is_active: row.is_active === "YES",
    last_polled_at: row.last_polled_at === null ? null : Number(row.last_polled_at),
    last_error: row.last_error,
    open_incidents: incidents
      .filter((i) => i.resolved_at === null)
      .map((i) => ({
        id: i.id,
        name: i.name,
        status: i.status,
        impact: i.impact,
        started_at: Number(i.started_at),
        url: i.shortlink,
      })),
  };
}

export async function GetUpstreamProviders(): Promise<UpstreamProvider[]> {
  return await Promise.all((await db.getUpstreamProviders()).map(present));
}

export async function SaveUpstreamProvider(input: UpstreamProviderInput, id?: number): Promise<UpstreamProvider> {
  if (id === undefined) {
    return await present(await db.insertUpstreamProvider(parseUpstreamProviderInput(input)));
  }
  const existing = await providerOf(id);
  const data = parseUpstreamProviderInput(input, existing);
  await db.updateUpstreamProvider(id, data, data.feed_url !== existing.feed_url);
  return await present((await db.getUpstreamProviderById(id))!);
}

export async function DeleteUpstreamProvider(id: number): Promise<{ success: boolean }> {
  await providerOf(id);
  await db.deleteUpstreamProvider(id);
  return { success: true };
}

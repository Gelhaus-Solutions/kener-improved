import db from "../db/db.js";
import { emit } from "../events/emit.js";
import { currentOrgId } from "../events/eventContext.js";
import { checkWebhookUrl, type UrlCheck } from "../notification/webhook_delivery.js";
import version from "../../version.js";
import { feedFetchUrl, parseFeed } from "./feeds.js";
import type { ParsedUpstreamIncident, UpstreamIncidentRecord, UpstreamProviderRecord } from "../types/upstream.js";

/**
 * KENER-73 (B8). Polls one provider's feed and records what changed.
 *
 * Polite to other people's status pages: ETag and Last-Modified are sent
 * back, redirects are not followed, and a slow or broken feed costs one
 * timeout. Never throws: a broken feed is written to `last_error` and must not
 * affect this instance's own page.
 */

/** Gap between two polls of one provider. */
export const POLL_INTERVAL_SECONDS = 5 * 60;
/** A provider is due this much early, so a scheduler tick arriving a second sooner than the last does not skip it. */
export const DUE_SLACK_SECONDS = 60;
export const FETCH_TIMEOUT_MS = 10_000;
export const MAX_FEED_BYTES = 2 * 1024 * 1024;

export interface PollDeps {
  fetch: typeof fetch;
  checkUrl: (url: string) => Promise<UrlCheck>;
  now: () => number;
}

const defaultDeps: PollDeps = {
  fetch: (input, init) => fetch(input, init),
  checkUrl: checkWebhookUrl,
  now: () => Math.floor(Date.now() / 1000),
};

export interface PollOutcome {
  opened: number;
  resolved: number;
  error: string | null;
}

const changed = (row: UpstreamIncidentRecord, next: ParsedUpstreamIncident): boolean =>
  row.name !== next.name ||
  row.status !== next.status ||
  row.impact !== next.impact ||
  row.shortlink !== next.shortlink ||
  Number(row.started_at) !== next.started_at ||
  (row.resolved_at === null ? null : Number(row.resolved_at)) !== next.resolved_at;

async function emitFor(
  type: "upstream.incident_opened" | "upstream.incident_resolved",
  provider: UpstreamProviderRecord,
  id: number,
  incident: ParsedUpstreamIncident,
): Promise<void> {
  await emit({
    org_id: currentOrgId(),
    type,
    aggregate_id: id,
    idempotency_key: `${type}:${id}`,
    payload: { provider_id: provider.id, provider_name: provider.name, ...incident },
  });
}

/** Stores the incidents of one fetch. Exported for tests. */
export async function recordUpstreamIncidents(
  provider: UpstreamProviderRecord,
  incidents: ParsedUpstreamIncident[],
): Promise<{ opened: number; resolved: number }> {
  let opened = 0;
  let resolved = 0;
  for (const incident of incidents) {
    await db.withTransaction(async () => {
      const existing = await db.getUpstreamIncidentByExternalId(provider.id, incident.external_id);
      if (!existing) {
        const row = await db.insertUpstreamIncident(provider.id, incident);
        // Something already over when first seen (a feed's history, on the first
        // poll) is recorded without an event.
        if (incident.resolved_at === null) {
          await emitFor("upstream.incident_opened", provider, row.id, incident);
          opened++;
        }
        return;
      }
      if (!changed(existing, incident)) return;
      await db.updateUpstreamIncident(existing.id, incident);
      if (existing.resolved_at === null && incident.resolved_at !== null) {
        await emitFor("upstream.incident_resolved", provider, existing.id, incident);
        resolved++;
      }
    });
  }
  return { opened, resolved };
}

type Fetched =
  | { notModified: true }
  | { notModified: false; body: unknown; etag: string | null; lastModified: string | null };

async function fetchFeed(provider: UpstreamProviderRecord, deps: PollDeps): Promise<Fetched> {
  const url = feedFetchUrl(provider.kind, provider.feed_url);
  if (!url.startsWith("https://")) throw new Error("The feed must be an https:// URL");
  const check = await deps.checkUrl(url);
  if (!check.allowed) throw new Error(check.reason ?? "The feed URL is not allowed");

  const headers: Record<string, string> = { "User-Agent": `Kener/${version()}`, Accept: "application/json" };
  if (provider.etag) headers["If-None-Match"] = provider.etag;
  if (provider.last_modified) headers["If-Modified-Since"] = provider.last_modified;
  const response = await deps.fetch(url, {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (response.status === 304) return { notModified: true };
  if (response.status >= 300 && response.status < 400) throw new Error(`The feed redirects (HTTP ${response.status})`);
  if (!response.ok) throw new Error(`The feed answered HTTP ${response.status}`);
  if (Number(response.headers.get("content-length")) > MAX_FEED_BYTES) throw new Error("The feed is larger than 2 MB");

  const text = await response.text();
  if (text.length > MAX_FEED_BYTES) throw new Error("The feed is larger than 2 MB");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("The feed is not JSON");
  }
  return {
    notModified: false,
    body,
    etag: response.headers.get("etag"),
    lastModified: response.headers.get("last-modified"),
  };
}

export async function pollUpstreamProvider(
  provider: UpstreamProviderRecord,
  deps: PollDeps = defaultDeps,
): Promise<PollOutcome> {
  const now = deps.now();
  const kept = { etag: provider.etag, last_modified: provider.last_modified };
  try {
    const result = await fetchFeed(provider, deps);
    if (result.notModified) {
      await db.setUpstreamProviderPollState(provider.id, { last_polled_at: now, last_error: null, ...kept });
      return { opened: 0, resolved: 0, error: null };
    }
    const counts = await recordUpstreamIncidents(provider, parseFeed(provider.kind, result.body));
    await db.setUpstreamProviderPollState(provider.id, {
      last_polled_at: now,
      last_error: null,
      etag: result.etag,
      last_modified: result.lastModified,
    });
    return { ...counts, error: null };
  } catch (err) {
    const error = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    try {
      await db.setUpstreamProviderPollState(provider.id, { last_polled_at: now, last_error: error, ...kept });
    } catch (stateErr) {
      console.error(`upstream: could not record the poll state of provider ${provider.id}:`, stateErr);
    }
    return { opened: 0, resolved: 0, error };
  }
}

/** Polls every active provider of the current org that is due. */
export async function pollDueUpstreamProviders(deps: PollDeps = defaultDeps): Promise<void> {
  const now = deps.now();
  for (const provider of await db.getUpstreamProviders()) {
    if (provider.is_active !== "YES") continue;
    const since = provider.last_polled_at === null ? Infinity : now - Number(provider.last_polled_at);
    if (since < POLL_INTERVAL_SECONDS - DUE_SLACK_SECONDS) continue;
    await pollUpstreamProvider(provider, deps);
  }
}

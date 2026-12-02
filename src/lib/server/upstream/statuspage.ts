import type { ParsedUpstreamIncident } from "../types/upstream.js";

/**
 * KENER-73 (B8). Atlassian Statuspage's public JSON, which AWS, GitHub, Stripe
 * and most hosted status pages share.
 *
 * The incidents endpoint carries the last fifty incidents, resolved ones
 * included, so a resolution is seen even when it happened between two polls.
 */

const MAX_NAME = 500;

/** The incidents endpoint for a feed URL: a `.json` URL as given, a page URL with the standard path. */
export function statuspageIncidentsUrl(feedUrl: string): string {
  const url = new URL(feedUrl.trim());
  if (url.pathname.endsWith(".json")) return url.toString();
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/v2/incidents.json`;
  url.search = "";
  return url.toString();
}

const seconds = (value: unknown): number | null => {
  if (typeof value !== "string" || value === "") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};

const httpUrl = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
};

/** The incidents in a Statuspage response. Entries without an id, a name or a start are skipped. */
export function parseStatuspageIncidents(body: unknown): ParsedUpstreamIncident[] {
  const incidents = (body as { incidents?: unknown } | null)?.incidents;
  if (!Array.isArray(incidents)) throw new Error("The feed has no incidents list");

  const out: ParsedUpstreamIncident[] = [];
  for (const raw of incidents) {
    const entry = raw as Record<string, unknown> | null;
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" || typeof entry.id === "number" ? String(entry.id) : "";
    const name = typeof entry.name === "string" ? entry.name.trim().slice(0, MAX_NAME) : "";
    const startedAt = seconds(entry.started_at) ?? seconds(entry.created_at);
    if (!id || !name || startedAt === null) continue;
    const status = typeof entry.status === "string" && entry.status ? entry.status : "investigating";
    const over = status === "resolved" || status === "postmortem";
    const resolvedAt = seconds(entry.resolved_at) ?? (over ? (seconds(entry.updated_at) ?? startedAt) : null);
    out.push({
      external_id: id.slice(0, 255),
      name,
      status: status.slice(0, 50),
      impact: typeof entry.impact === "string" && entry.impact ? entry.impact.slice(0, 50) : "none",
      shortlink: httpUrl(entry.shortlink),
      started_at: startedAt,
      resolved_at: resolvedAt,
    });
  }
  return out;
}

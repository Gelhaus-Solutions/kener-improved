import type { ParsedUpstreamIncident } from "../types/upstream.js";

/**
 * KENER-73 (B8). Google Cloud's public incident feed
 * (https://status.cloud.google.com/incidents.json): an array, newest first,
 * with `end` null while an incident is open.
 *
 * Severity is mapped onto Statuspage's impact scale so consumers see one
 * vocabulary: low is minor, medium is major, high is critical.
 */

const BASE = "https://status.cloud.google.com/";
const IMPACT: Record<string, string> = { low: "minor", medium: "major", high: "critical" };

const seconds = (value: unknown): number | null => {
  if (typeof value !== "string" || value === "") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};

export function parseGoogleCloudIncidents(body: unknown): ParsedUpstreamIncident[] {
  if (!Array.isArray(body)) throw new Error("The feed is not a list of incidents");
  const out: ParsedUpstreamIncident[] = [];
  for (const raw of body) {
    const entry = raw as Record<string, unknown> | null;
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" ? entry.id : "";
    const name = typeof entry.external_desc === "string" ? entry.external_desc.trim().slice(0, 500) : "";
    const startedAt = seconds(entry.begin) ?? seconds(entry.created);
    if (!id || !name || startedAt === null) continue;
    const resolvedAt = seconds(entry.end);
    const latest = (entry.most_recent_update as { status?: unknown } | null)?.status;
    const severity = typeof entry.severity === "string" ? entry.severity.toLowerCase() : "";
    let shortlink: string | null = null;
    if (typeof entry.uri === "string" && entry.uri) {
      try {
        shortlink = new URL(entry.uri, BASE).toString();
      } catch {
        shortlink = null;
      }
    }
    out.push({
      external_id: id.slice(0, 255),
      name,
      status:
        resolvedAt !== null
          ? "resolved"
          : typeof latest === "string" && latest
            ? latest.toLowerCase().slice(0, 50)
            : "investigating",
      impact: IMPACT[severity] ?? "none",
      shortlink,
      started_at: startedAt,
      resolved_at: resolvedAt,
    });
  }
  return out;
}

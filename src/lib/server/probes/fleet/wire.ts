import type { MonitoringResult } from "../../types/monitor.js";

/**
 * What Kener and the Cloudflare probe Worker say to each other (KENER-112).
 *
 * Shared by both sides, so it imports types only: the Worker bundles this file
 * and must not pull Knex or BullMQ along with it.
 *
 * A check and its outcome are the existing probe `assign` and `result` frames
 * without the envelope, and the result is the unchanged `MonitoringResult`.
 * A fleet region therefore feeds the same dispatch and merge as any other
 * probe agent; nothing downstream learns a second result format.
 */

export const FLEET_VERSION = 1;

/**
 * Durable Object location hints. Placement is best effort and only the first
 * `get()` of a named object honours it; a hint with no Durable Object presence
 * (South America at the time of writing) lands in a neighbouring area.
 */
export const LOCATION_HINTS = ["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"] as const;
export type LocationHint = (typeof LOCATION_HINTS)[number];

export function isLocationHint(value: unknown): value is LocationHint {
  return typeof value === "string" && (LOCATION_HINTS as readonly string[]).includes(value);
}

/** One check for the Worker to run. `type_data` arrives with `$SECRET` tokens resolved. */
export interface FleetCheck {
  /** Correlation id the outcome echoes. */
  id: string;
  monitor_tag: string;
  monitor_type: string;
  type_data: unknown;
  /** The minute the result is stored at; echoed, never taken from the Worker's clock. */
  ts: number;
  timeout_ms: number;
}

export interface FleetRegionRequest {
  hint: LocationHint;
  checks: FleetCheck[];
}

export interface FleetRequest {
  v: number;
  id: string;
  regions: FleetRegionRequest[];
}

export type FleetOutcome =
  | { id: string; monitor_tag: string; ts: number; kind: "result"; result: MonitoringResult }
  /**
   * Not run. Kener checks it some other way, the same as a probe `reject`.
   * `unreachable` marks one the entry Worker wrote because the region's object
   * did not answer for it.
   */
  | { id: string; monitor_tag: string; ts: number; kind: "reject"; reason: string; unreachable?: boolean };

export interface FleetRegionResponse {
  hint: LocationHint;
  outcomes: FleetOutcome[];
}

export interface FleetResponse {
  v: number;
  /** The request id this answers. */
  id: string;
  regions: FleetRegionResponse[];
}

export const SIGNATURE_HEADER = "x-kener-fleet-signature";
export const TIMESTAMP_HEADER = "x-kener-fleet-timestamp";

/** Largest request body the Worker reads, in bytes. */
export const MAX_REQUEST_BYTES = 1_000_000;
/** Largest number of checks in one request. */
export const MAX_CHECKS_PER_REQUEST = 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCheck(value: unknown): value is FleetCheck {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.monitor_tag === "string" &&
    typeof value.monitor_type === "string" &&
    typeof value.ts === "number" &&
    Number.isFinite(value.ts) &&
    typeof value.timeout_ms === "number" &&
    Number.isFinite(value.timeout_ms) &&
    value.timeout_ms > 0
  );
}

/** Narrows parsed JSON to a request, or says why it is not one. */
export function parseFleetRequest(raw: unknown): { ok: true; request: FleetRequest } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: "body is not an object" };
  if (raw.v !== FLEET_VERSION) return { ok: false, reason: `unsupported fleet version ${String(raw.v)}` };
  if (typeof raw.id !== "string" || raw.id.length === 0) return { ok: false, reason: "id is required" };
  if (!Array.isArray(raw.regions)) return { ok: false, reason: "regions must be an array" };

  let total = 0;
  const regions: FleetRegionRequest[] = [];
  for (const region of raw.regions) {
    if (!isRecord(region) || !isLocationHint(region.hint)) {
      return { ok: false, reason: "every region needs a known location hint" };
    }
    if (!Array.isArray(region.checks) || !region.checks.every(isCheck)) {
      return { ok: false, reason: `region ${region.hint} carries a malformed check` };
    }
    total += region.checks.length;
    if (total > MAX_CHECKS_PER_REQUEST) return { ok: false, reason: "too many checks in one request" };
    regions.push({ hint: region.hint, checks: region.checks });
  }
  return { ok: true, request: { v: FLEET_VERSION, id: raw.id, regions } };
}

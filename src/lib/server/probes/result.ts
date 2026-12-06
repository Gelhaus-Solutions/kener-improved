import type { MonitoringResult } from "../types/monitor.js";

/**
 * Narrows what arrived on the wire to a `MonitoringResult`.
 *
 * A probe is somebody else's process on somebody else's hardware, so its result
 * is validated rather than cast. `status` and `type` are the two the storage
 * path indexes and renders on; a missing latency is zero, which is what a local
 * check records for a status it did not time.
 */
export function normaliseResult(raw: unknown): MonitoringResult | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.status !== "string" || value.status.length === 0) return null;
  if (typeof value.type !== "string" || value.type.length === 0) return null;

  const latency = Number(value.latency);
  const result: MonitoringResult = {
    status: value.status,
    latency: Number.isFinite(latency) && latency >= 0 ? latency : 0,
    type: value.type,
  };
  if (typeof value.error_message === "string") result.error_message = value.error_message;
  if (typeof value.raw_status === "string") result.raw_status = value.raw_status;
  return result;
}

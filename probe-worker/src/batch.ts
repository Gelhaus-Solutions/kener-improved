import type { FleetCheck } from "../../src/lib/server/probes/fleet/wire.js";

/**
 * Workers allow 50 external subrequests per invocation on the free plan. Five are
 * left unspent as headroom, and every redirect hop draws from the same pool.
 */
export const DEFAULT_SUBREQUEST_BUDGET = 45;

/**
 * How many checks one Durable Object invocation is given. Half the budget, so a
 * typical check can follow a redirect or two before the pool runs dry.
 */
export const DEFAULT_CHECKS_PER_INVOCATION = 22;

/** Splits a region's checks into invocation-sized batches, keeping their order. */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** The entry Worker's internal hand-off to a region object: an array of checks. */
export function parseCheckBatch(raw: unknown): FleetCheck[] | null {
  if (!Array.isArray(raw)) return null;
  for (const item of raw) {
    if (typeof item !== "object" || item === null) return null;
    const check = item as Record<string, unknown>;
    if (typeof check.id !== "string" || typeof check.monitor_tag !== "string") return null;
    if (typeof check.monitor_type !== "string" || typeof check.ts !== "number") return null;
    if (typeof check.timeout_ms !== "number" || !(check.timeout_ms > 0)) return null;
  }
  return raw as FleetCheck[];
}

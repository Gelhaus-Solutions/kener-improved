import type { KeyObject } from "node:crypto";
import { REPORT_GRAINS } from "../reports/reportData.js";
import { REPORT_SCOPE_TYPES, type MonitorScopeType } from "../services/monitorScope.js";
import type { RollupGrain } from "../types/db.js";
import { loadPrivateKey } from "./sign.js";
import type { EvidenceRequest } from "./source.js";

/** The same ceiling the report endpoints use. */
export const MAX_EVIDENCE_RANGE_SECONDS = 400 * 86400;

/** The environment variable naming the Ed25519 private key (PEM) archives are signed with. */
export const SIGNING_KEY_ENV = "KENER_EVIDENCE_SIGNING_KEY_FILE";

export class EvidenceRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvidenceRequestError";
  }
}

type Params = { get(name: string): string | null };

/** `2026-01-31` is that day's midnight UTC; a bare integer is UTC seconds. */
export function parseInstant(value: string, name: string): number {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const ms = Date.parse(`${value}T00:00:00Z`);
    if (Number.isFinite(ms)) return ms / 1000;
  } else if (/^\d{1,12}$/.test(value)) {
    return Number(value);
  }
  throw new EvidenceRequestError(`${name} must be a date (YYYY-MM-DD) or UTC seconds`);
}

/**
 * The request a query string or the CLI's flags describe.
 *
 * `from` and `to` are required: an evidence archive for "the last thirty days"
 * is not evidence of anything an auditor can name, and a default would be a
 * period nobody chose.
 */
export function parseEvidenceRequest(params: Params): EvidenceRequest {
  const rawFrom = params.get("from");
  const rawTo = params.get("to");
  if (!rawFrom || !rawTo) throw new EvidenceRequestError("from and to are required");
  const from = parseInstant(rawFrom, "from");
  const to = parseInstant(rawTo, "to");
  if (to <= from) throw new EvidenceRequestError("to must be after from");
  if (to - from > MAX_EVIDENCE_RANGE_SECONDS) {
    throw new EvidenceRequestError(`the period may not exceed ${MAX_EVIDENCE_RANGE_SECONDS / 86400} days`);
  }

  const scopeType = (params.get("scope_type") ?? "ALL") as MonitorScopeType;
  if (!REPORT_SCOPE_TYPES.includes(scopeType)) {
    throw new EvidenceRequestError(`scope_type must be one of ${REPORT_SCOPE_TYPES.join(", ")}`);
  }
  const scopeRef = params.get("scope_ref") ?? "";
  if (scopeType !== "ALL" && scopeRef === "")
    throw new EvidenceRequestError("scope_ref is required unless scope_type is ALL");

  const grain = (params.get("grain") ?? "1d") as RollupGrain;
  if (!REPORT_GRAINS.includes(grain))
    throw new EvidenceRequestError(`grain must be one of ${REPORT_GRAINS.join(", ")}`);

  return {
    scopeType,
    scopeRef,
    from,
    to,
    grain,
    excludeMaintenance: (params.get("exclude_maintenance") ?? "1") !== "0",
    degradedCountsAsBad: (params.get("degraded_counts_as_bad") ?? "0") !== "0",
  };
}

/** The signing key the environment names, or null when archives are only hashed. */
export function signingKeyFromEnv(env: NodeJS.ProcessEnv = process.env): KeyObject | null {
  const file = env[SIGNING_KEY_ENV];
  return file ? loadPrivateKey(file) : null;
}

export function evidenceFilename(request: EvidenceRequest): string {
  const day = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10).replace(/-/g, "");
  const scope =
    request.scopeType === "ALL"
      ? "ALL"
      : `${request.scopeType}-${request.scopeRef}`.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 48);
  return `evidence-${scope}-${day(request.from)}-${day(request.to)}.tar.gz`;
}

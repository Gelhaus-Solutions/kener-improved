import {
  FLEET_VERSION,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  isLocationHint,
  type FleetOutcome,
  type FleetRegionResponse,
  type FleetRequest,
  type FleetResponse,
} from "./wire.js";
import { signRequest, verifyResponse } from "./sign.js";

/**
 * Kener's side of one exchange with the probe Worker (KENER-112).
 *
 * Sends a signed request and returns the response only if it is signed, for this
 * request, and shaped as promised. Everything else throws `FleetError`, which the
 * caller treats the way it treats a dead probe: check locally.
 *
 * A response is a claim, so it is narrowed here rather than cast. Outcomes for
 * checks that were never sent are dropped and checks without an outcome are the
 * caller's to notice, because the caller holds what it asked for.
 */

export class FleetError extends Error {}

export interface CallOptions {
  /** The Worker's base URL, e.g. https://kener-probe-fleet.example.workers.dev */
  url: string;
  secret: string;
  request: FleetRequest;
  /** Gives up after this long. The Worker's own chunks run in parallel, so it is the slowest check, not the sum. */
  timeoutMs: number;
  fetch?: typeof fetch;
  nowSeconds?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOutcome(value: unknown): value is FleetOutcome {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || typeof value.monitor_tag !== "string" || typeof value.ts !== "number")
    return false;
  if (value.kind === "reject") return typeof value.reason === "string";
  if (value.kind !== "result" || !isRecord(value.result)) return false;
  return (
    typeof value.result.status === "string" && value.result.status.length > 0 && typeof value.result.type === "string"
  );
}

export async function callFleet(options: CallOptions): Promise<FleetResponse> {
  const send = options.fetch ?? fetch;
  const now = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const body = JSON.stringify(options.request);
  const timestamp = now();
  const signature = await signRequest(options.secret, timestamp, body);

  let response: Response;
  try {
    response = await send(new URL("/v1/run", options.url).toString(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [TIMESTAMP_HEADER]: String(timestamp),
        [SIGNATURE_HEADER]: signature,
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (error) {
    throw new FleetError(`the fleet could not be reached: ${error instanceof Error ? error.message : "unknown"}`);
  }

  const text = await response.text();
  if (!response.ok) throw new FleetError(`the fleet answered ${response.status}`);

  const verified = await verifyResponse(options.secret, {
    timestamp: response.headers.get(TIMESTAMP_HEADER),
    signature: response.headers.get(SIGNATURE_HEADER),
    requestSignature: signature,
    body: text,
  });
  if (!verified) throw new FleetError("the fleet's response was not signed for this request");

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new FleetError("the fleet's response is not JSON");
  }
  if (
    !isRecord(parsed) ||
    parsed.v !== FLEET_VERSION ||
    parsed.id !== options.request.id ||
    !Array.isArray(parsed.regions)
  ) {
    throw new FleetError("the fleet's response does not answer this request");
  }

  const sent = new Map(options.request.regions.map((r) => [r.hint, new Set(r.checks.map((c) => c.id))]));
  const regions: FleetRegionResponse[] = [];
  for (const region of parsed.regions) {
    if (!isRecord(region) || !isLocationHint(region.hint) || !Array.isArray(region.outcomes)) continue;
    const ids = sent.get(region.hint);
    if (!ids) continue;
    regions.push({
      hint: region.hint,
      outcomes: region.outcomes.filter((o): o is FleetOutcome => isOutcome(o) && ids.has(o.id)),
    });
  }
  return { v: FLEET_VERSION, id: options.request.id, regions };
}

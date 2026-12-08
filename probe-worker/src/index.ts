import {
  FLEET_VERSION,
  MAX_REQUEST_BYTES,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  parseFleetRequest,
  type FleetCheck,
  type FleetOutcome,
  type FleetResponse,
  type LocationHint,
} from "../../src/lib/server/probes/fleet/wire.js";
import { signResponse, verifyRequest } from "../../src/lib/server/probes/fleet/sign.js";
import { DEFAULT_CHECKS_PER_INVOCATION, chunk } from "./batch.js";

export { RegionProbe } from "./region.js";

/**
 * The entry Worker (KENER-112).
 *
 * Kener POSTs a signed batch of checks, addressed by location hint. Each hint's
 * checks go to that hint's Durable Object in invocation-sized chunks, in
 * parallel, and the outcomes come back in the response. Kener initiates every
 * check, so the Worker needs no schedule, no list of its own and no way to reach
 * Kener.
 *
 * A chunk that cannot be delivered becomes `reject` outcomes, never silence:
 * Kener reads a reject as "check it yourself", which is the same fallback every
 * other unhappy probe path takes. Those rejects are marked `unreachable`, so
 * Kener does not count the region as seen.
 */

interface StubLike {
  fetch(request: Request): Promise<Response>;
}

export interface FleetEnv {
  /** Set with `wrangler secret put`; never in a file. */
  KENER_FLEET_SECRET?: string;
  REGION_PROBE: {
    idFromName(name: string): unknown;
    get(id: unknown, options?: { locationHint?: string }): StubLike;
  };
  CHECKS_PER_INVOCATION?: string;
}

function checksPerInvocation(env: FleetEnv): number {
  const configured = Number(env.CHECKS_PER_INVOCATION);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_CHECKS_PER_INVOCATION;
}

/** For checks the region's object did not answer. */
function rejectAll(checks: FleetCheck[], reason: string): FleetOutcome[] {
  return checks.map((c) => ({
    id: c.id,
    monitor_tag: c.monitor_tag,
    ts: c.ts,
    kind: "reject" as const,
    reason,
    unreachable: true,
  }));
}

async function runChunk(env: FleetEnv, hint: LocationHint, checks: FleetCheck[]): Promise<FleetOutcome[]> {
  try {
    const stub = env.REGION_PROBE.get(env.REGION_PROBE.idFromName(`region-${hint}`), { locationHint: hint });
    const response = await stub.fetch(
      new Request("https://region.invalid/run", { method: "POST", body: JSON.stringify(checks) }),
    );
    if (!response.ok) return rejectAll(checks, `the ${hint} probe answered ${response.status}`);
    const answered = (await response.json()) as unknown;
    const byId = new Map<string, FleetOutcome>();
    if (Array.isArray(answered)) for (const outcome of answered as FleetOutcome[]) byId.set(outcome?.id, outcome);
    // Whatever the object did not answer for is rejected, so no check is lost silently.
    return checks.map((c) => byId.get(c.id) ?? rejectAll([c], `the ${hint} probe gave no outcome`)[0]);
  } catch (error) {
    return rejectAll(
      checks,
      `the ${hint} probe could not be reached: ${error instanceof Error ? error.message : "unknown"}`,
    );
  }
}

function plain(status: number, text: string): Response {
  return new Response(text, { status, headers: { "content-type": "text/plain" } });
}

export async function handleRequest(request: Request, env: FleetEnv, nowSeconds: number): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/healthz") return plain(200, "ok");
  if (url.pathname !== "/v1/run") return plain(404, "not found");
  if (request.method !== "POST") return plain(405, "method not allowed");

  const secret = env.KENER_FLEET_SECRET;
  if (!secret) return plain(503, "the fleet secret is not set");

  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_REQUEST_BYTES) return plain(413, "request too large");
  const body = await request.text();
  if (body.length > MAX_REQUEST_BYTES) return plain(413, "request too large");

  const signature = request.headers.get(SIGNATURE_HEADER);
  const timestamp = request.headers.get(TIMESTAMP_HEADER);
  const verified = await verifyRequest(secret, { timestamp, signature, body, nowSeconds });
  if (!verified.ok) return plain(401, "unauthorized");

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(body);
  } catch {
    return plain(400, "body is not JSON");
  }
  const parsed = parseFleetRequest(parsedBody);
  if (!parsed.ok) return plain(400, parsed.reason);

  const size = checksPerInvocation(env);
  const regions = await Promise.all(
    parsed.request.regions.map(async ({ hint, checks }) => {
      const chunks = await Promise.all(chunk(checks, size).map((part) => runChunk(env, hint, part)));
      return { hint, outcomes: chunks.flat() };
    }),
  );

  const payload: FleetResponse = { v: FLEET_VERSION, id: parsed.request.id, regions };
  const text = JSON.stringify(payload);
  const responseSignature = await signResponse(secret, nowSeconds, signature as string, text);
  return new Response(text, {
    status: 200,
    headers: {
      "content-type": "application/json",
      [TIMESTAMP_HEADER]: String(nowSeconds),
      [SIGNATURE_HEADER]: responseSignature,
    },
  });
}

export default {
  fetch(request: Request, env: FleetEnv): Promise<Response> {
    return handleRequest(request, env, Math.floor(Date.now() / 1000));
  },
};

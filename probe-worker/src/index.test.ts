import { describe, it, expect } from "vitest";
import {
  FLEET_VERSION,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  type FleetCheck,
  type FleetOutcome,
  type FleetResponse,
} from "../../src/lib/server/probes/fleet/wire.js";
import { signRequest, verifyResponse } from "../../src/lib/server/probes/fleet/sign.js";
import { chunk, parseCheckBatch } from "./batch.js";
import { handleRequest, type FleetEnv } from "./index.js";

const SECRET = "fleet-test-secret";
const NOW = 1_800_000_000;

const check = (id: string): FleetCheck => ({
  id,
  monitor_tag: `tag-${id}`,
  monitor_type: "API",
  type_data: { url: "https://example.com/" },
  ts: 1_799_999_940,
  timeout_ms: 15_000,
});

const up = (c: FleetCheck): FleetOutcome => ({
  id: c.id,
  monitor_tag: c.monitor_tag,
  ts: c.ts,
  kind: "result",
  result: { status: "UP", latency: 12, type: "REALTIME" },
});

interface Recorded {
  names: string[];
  hints: Array<string | undefined>;
  batches: FleetCheck[][];
}

function fakeEnv(
  answer: (checks: FleetCheck[]) => Response | Promise<Response> = (checks) => Response.json(checks.map(up)),
  extra: Partial<FleetEnv> = {},
): { env: FleetEnv; seen: Recorded } {
  const seen: Recorded = { names: [], hints: [], batches: [] };
  const env: FleetEnv = {
    KENER_FLEET_SECRET: SECRET,
    REGION_PROBE: {
      idFromName: (name) => {
        seen.names.push(name);
        return name;
      },
      get: (_id, options) => {
        seen.hints.push(options?.locationHint);
        return {
          fetch: async (request) => {
            const checks = (await request.json()) as FleetCheck[];
            seen.batches.push(checks);
            return answer(checks);
          },
        };
      },
    },
    ...extra,
  };
  return { env, seen };
}

async function signed(body: unknown, opts: { secret?: string; timestamp?: number } = {}): Promise<Request> {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const timestamp = opts.timestamp ?? NOW;
  const signature = await signRequest(opts.secret ?? SECRET, timestamp, text);
  return new Request("https://fleet.example/v1/run", {
    method: "POST",
    body: text,
    headers: { [SIGNATURE_HEADER]: signature, [TIMESTAMP_HEADER]: String(timestamp) },
  });
}

const request = (regions: unknown) => ({ v: FLEET_VERSION, id: "r1", regions });

describe("routing", () => {
  it("answers the health check without authentication", async () => {
    const response = await handleRequest(new Request("https://fleet.example/healthz"), fakeEnv().env, NOW);
    expect(response.status).toBe(200);
  });

  it("knows no other path and only POST to /v1/run", async () => {
    const { env } = fakeEnv();
    expect((await handleRequest(new Request("https://fleet.example/"), env, NOW)).status).toBe(404);
    expect((await handleRequest(new Request("https://fleet.example/v1/run"), env, NOW)).status).toBe(405);
  });

  it("refuses to run with no secret configured", async () => {
    const { env } = fakeEnv(undefined, { KENER_FLEET_SECRET: undefined });
    expect((await handleRequest(await signed(request([])), env, NOW)).status).toBe(503);
  });
});

describe("authentication", () => {
  it("refuses an unsigned request", async () => {
    const unsigned = new Request("https://fleet.example/v1/run", { method: "POST", body: JSON.stringify(request([])) });
    expect((await handleRequest(unsigned, fakeEnv().env, NOW)).status).toBe(401);
  });

  it("refuses a request signed with another secret, and runs nothing", async () => {
    const { env, seen } = fakeEnv();
    const response = await handleRequest(
      await signed(request([{ hint: "weur", checks: [check("a")] }]), { secret: "other" }),
      env,
      NOW,
    );
    expect(response.status).toBe(401);
    expect(seen.batches).toHaveLength(0);
  });

  it("refuses a stale request", async () => {
    const response = await handleRequest(await signed(request([]), { timestamp: NOW - 600 }), fakeEnv().env, NOW);
    expect(response.status).toBe(401);
  });

  it("refuses a body changed after signing", async () => {
    const original = await signed(request([]));
    const tampered = new Request(original.url, {
      method: "POST",
      headers: original.headers,
      body: JSON.stringify(request([{ hint: "weur", checks: [check("evil")] }])),
    });
    const { env, seen } = fakeEnv();
    expect((await handleRequest(tampered, env, NOW)).status).toBe(401);
    expect(seen.batches).toHaveLength(0);
  });

  it("does not leak why it refused", async () => {
    const stale = await handleRequest(await signed(request([]), { timestamp: NOW - 600 }), fakeEnv().env, NOW);
    const wrong = await handleRequest(await signed(request([]), { secret: "x" }), fakeEnv().env, NOW);
    expect(await stale.text()).toBe(await wrong.text());
  });
});

describe("validation", () => {
  it("refuses a signed body that is not JSON", async () => {
    expect((await handleRequest(await signed("not json"), fakeEnv().env, NOW)).status).toBe(400);
  });

  it("refuses an unknown location hint before running anything", async () => {
    const { env, seen } = fakeEnv();
    const response = await handleRequest(await signed(request([{ hint: "mars", checks: [check("a")] }])), env, NOW);
    expect(response.status).toBe(400);
    expect(seen.batches).toHaveLength(0);
  });

  it("refuses a body over the size limit", async () => {
    const big = "x".repeat(1_000_001);
    expect((await handleRequest(await signed(big), fakeEnv().env, NOW)).status).toBe(413);
  });
});

describe("running a request", () => {
  async function run(env: FleetEnv, regions: unknown) {
    const req = await signed(request(regions));
    const signature = req.headers.get(SIGNATURE_HEADER) as string;
    const response = await handleRequest(req, env, NOW);
    return { response, signature, text: await response.clone().text() };
  }

  it("places each region at its own hint, one named object per hint", async () => {
    const { env, seen } = fakeEnv();
    const { response } = await run(env, [
      { hint: "weur", checks: [check("a")] },
      { hint: "apac", checks: [check("b")] },
    ]);
    expect(response.status).toBe(200);
    expect(seen.names.sort()).toEqual(["region-apac", "region-weur"]);
    expect(seen.hints.sort()).toEqual(["apac", "weur"]);
  });

  it("answers with every outcome under its hint, and signs the response to the request", async () => {
    const { env } = fakeEnv();
    const { response, signature, text } = await run(env, [
      { hint: "weur", checks: [check("a"), check("b")] },
      { hint: "apac", checks: [check("c")] },
    ]);
    const body = JSON.parse(text) as FleetResponse;
    expect(body.id).toBe("r1");
    expect(body.regions.map((r) => [r.hint, r.outcomes.map((o) => o.id)])).toEqual([
      ["weur", ["a", "b"]],
      ["apac", ["c"]],
    ]);
    const verified = await verifyResponse(SECRET, {
      timestamp: response.headers.get(TIMESTAMP_HEADER),
      signature: response.headers.get(SIGNATURE_HEADER),
      requestSignature: signature,
      body: text,
    });
    expect(verified).toBe(true);
  });

  it("splits a region into invocation-sized chunks and keeps the order", async () => {
    const { env, seen } = fakeEnv(undefined, { CHECKS_PER_INVOCATION: "2" });
    const ids = ["a", "b", "c", "d", "e"];
    const { text } = await run(env, [{ hint: "weur", checks: ids.map(check) }]);
    expect(seen.batches.map((b) => b.length).sort()).toEqual([1, 2, 2]);
    const body = JSON.parse(text) as FleetResponse;
    expect(body.regions[0].outcomes.map((o) => o.id)).toEqual(ids);
  });

  it("answers an empty request with an empty, still signed, response", async () => {
    const { response, text } = await run(fakeEnv().env, []);
    expect(response.status).toBe(200);
    expect((JSON.parse(text) as FleetResponse).regions).toEqual([]);
  });

  it("turns a failing region object into rejects for its checks only", async () => {
    const { env } = fakeEnv((checks) =>
      checks[0].id === "a" ? new Response("boom", { status: 500 }) : Response.json(checks.map(up)),
    );
    const { text } = await run(env, [
      { hint: "weur", checks: [check("a")] },
      { hint: "apac", checks: [check("b")] },
    ]);
    const [weur, apac] = (JSON.parse(text) as FleetResponse).regions;
    expect(weur.outcomes[0]).toMatchObject({
      kind: "reject",
      reason: "the weur probe answered 500",
      unreachable: true,
    });
    expect(apac.outcomes[0].kind).toBe("result");
  });

  it("turns a thrown error into rejects", async () => {
    const { env } = fakeEnv(() => {
      throw new Error("no such object");
    });
    const { text } = await run(env, [{ hint: "weur", checks: [check("a")] }]);
    const outcome = (JSON.parse(text) as FleetResponse).regions[0].outcomes[0];
    expect(outcome).toMatchObject({ kind: "reject", unreachable: true });
    expect((outcome as { reason: string }).reason).toContain("no such object");
  });

  it("rejects a check the object gave no outcome for", async () => {
    const { env } = fakeEnv((checks) => Response.json(checks.slice(1).map(up)));
    const { text } = await run(env, [{ hint: "weur", checks: [check("a"), check("b")] }]);
    const outcomes = (JSON.parse(text) as FleetResponse).regions[0].outcomes;
    expect(outcomes.map((o) => o.kind)).toEqual(["reject", "result"]);
    expect(outcomes[0]).toMatchObject({ id: "a", monitor_tag: "tag-a", ts: 1_799_999_940, unreachable: true });
  });

  it("leaves a reject the object gave itself unmarked", async () => {
    const { env } = fakeEnv((checks) =>
      Response.json(checks.map(({ id, monitor_tag, ts }) => ({ id, monitor_tag, ts, kind: "reject", reason: "no" }))),
    );
    const { text } = await run(env, [{ hint: "weur", checks: [check("a")] }]);
    expect((JSON.parse(text) as FleetResponse).regions[0].outcomes[0]).not.toHaveProperty("unreachable");
  });

  it("ignores an outcome for a check it was never given", async () => {
    const { env } = fakeEnv((checks) => Response.json([...checks.map(up), up(check("stranger"))]));
    const { text } = await run(env, [{ hint: "weur", checks: [check("a")] }]);
    expect((JSON.parse(text) as FleetResponse).regions[0].outcomes.map((o) => o.id)).toEqual(["a"]);
  });
});

describe("batch helpers", () => {
  it("chunks without losing or reordering", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 3)).toEqual([]);
  });

  it("accepts only an array of well formed checks", () => {
    expect(parseCheckBatch([check("a")])).toHaveLength(1);
    expect(parseCheckBatch({})).toBeNull();
    expect(parseCheckBatch([{ id: "a" }])).toBeNull();
    expect(parseCheckBatch([null])).toBeNull();
  });
});

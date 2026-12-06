import { describe, it, expect } from "vitest";
import { FleetError, callFleet } from "./client.js";
import { signResponse } from "./sign.js";
import { FLEET_VERSION, SIGNATURE_HEADER, TIMESTAMP_HEADER, type FleetRequest } from "./wire.js";

const SECRET = "fleet-test-secret";
const NOW = 1_800_000_000;

const request: FleetRequest = {
  v: FLEET_VERSION,
  id: "r1",
  regions: [
    {
      hint: "weur",
      checks: [
        {
          id: "a",
          monitor_tag: "site",
          monitor_type: "API",
          type_data: { url: "https://example.com/" },
          ts: 100,
          timeout_ms: 15_000,
        },
      ],
    },
  ],
};

const outcome = (id: string) => ({
  id,
  monitor_tag: "site",
  ts: 100,
  kind: "result",
  result: { status: "UP", latency: 5, type: "REALTIME" },
});

/** A fake Worker: answers with `payload`, signed the way the real one signs. */
function worker(payload: unknown, opts: { secret?: string; status?: number; tamper?: boolean } = {}) {
  const seen: { headers?: Headers; body?: string; url?: string } = {};
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.url = url;
    seen.headers = new Headers(init.headers);
    seen.body = init.body as string;
    const text = JSON.stringify(payload);
    const signature = await signResponse(
      opts.secret ?? SECRET,
      NOW,
      seen.headers.get(SIGNATURE_HEADER) as string,
      text,
    );
    return new Response(opts.tamper ? text.replace("UP", "DOWN") : text, {
      status: opts.status ?? 200,
      headers: { [TIMESTAMP_HEADER]: String(NOW), [SIGNATURE_HEADER]: signature },
    });
  }) as unknown as typeof fetch;
  return { fetchFn, seen };
}

const good = { v: FLEET_VERSION, id: "r1", regions: [{ hint: "weur", outcomes: [outcome("a")] }] };
const call = (fetchFn: typeof fetch, over: Partial<Parameters<typeof callFleet>[0]> = {}) =>
  callFleet({
    url: "https://fleet.example.workers.dev",
    secret: SECRET,
    request,
    timeoutMs: 5000,
    fetch: fetchFn,
    nowSeconds: () => NOW,
    ...over,
  });

describe("callFleet", () => {
  it("sends a signed POST to /v1/run and returns the verified outcomes", async () => {
    const w = worker(good);
    const response = await call(w.fetchFn);
    expect(w.seen.url).toBe("https://fleet.example.workers.dev/v1/run");
    expect(w.seen.headers?.get(TIMESTAMP_HEADER)).toBe(String(NOW));
    expect(w.seen.headers?.get(SIGNATURE_HEADER)).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(w.seen.body as string)).toEqual(request);
    expect(response.regions[0].outcomes.map((o) => o.id)).toEqual(["a"]);
  });

  it("refuses a response signed with another key", async () => {
    await expect(call(worker(good, { secret: "other" }).fetchFn)).rejects.toThrow(FleetError);
  });

  it("refuses a response changed in transit", async () => {
    await expect(call(worker(good, { tamper: true }).fetchFn)).rejects.toThrow("not signed for this request");
  });

  it("refuses a response to another request id", async () => {
    await expect(call(worker({ ...good, id: "other" }).fetchFn)).rejects.toThrow("does not answer this request");
  });

  it("refuses an unsigned response", async () => {
    const plain = (async () => new Response(JSON.stringify(good))) as unknown as typeof fetch;
    await expect(call(plain)).rejects.toThrow(FleetError);
  });

  it("raises a FleetError for a non-200, without the body", async () => {
    await expect(call(worker({ secret: "leak" }, { status: 401 }).fetchFn)).rejects.toThrow("the fleet answered 401");
  });

  it("raises a FleetError when the Worker cannot be reached", async () => {
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(call(down)).rejects.toThrow("the fleet could not be reached: fetch failed");
  });

  it("drops outcomes for checks it never sent and regions it never asked", async () => {
    const payload = {
      ...good,
      regions: [
        { hint: "weur", outcomes: [outcome("a"), outcome("stranger")] },
        { hint: "apac", outcomes: [outcome("a")] },
      ],
    };
    const response = await call(worker(payload).fetchFn);
    expect(response.regions).toHaveLength(1);
    expect(response.regions[0].outcomes.map((o) => o.id)).toEqual(["a"]);
  });

  it("drops a malformed outcome instead of trusting it", async () => {
    const bad = { id: "a", monitor_tag: "site", ts: 100, kind: "result", result: { status: "", type: "REALTIME" } };
    const response = await call(worker({ ...good, regions: [{ hint: "weur", outcomes: [bad] }] }).fetchFn);
    expect(response.regions[0].outcomes).toEqual([]);
  });
});

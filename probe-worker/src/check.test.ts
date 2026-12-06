import { describe, it, expect } from "vitest";
import { DefaultAPIEval } from "../../src/lib/anywhere.js";
import type { FleetCheck } from "../../src/lib/server/probes/fleet/wire.js";
import { runCheck, runChecks, type CheckDeps } from "./check.js";

type Call = { url: string; init: RequestInit };

function make(typeData: Record<string, unknown> = {}, over: Partial<FleetCheck> = {}): FleetCheck {
  return {
    id: "c1",
    monitor_tag: "site",
    monitor_type: "API",
    type_data: { url: "https://example.com/", method: "GET", ...typeData },
    ts: 1_800_000_000,
    timeout_ms: 15_000,
    ...over,
  };
}

function deps(handler: (call: Call, n: number) => Response | Promise<Response>, budget = 45) {
  const calls: Call[] = [];
  let clock = 1000;
  const value: CheckDeps = {
    fetch: async (url, init) => {
      calls.push({ url, init });
      clock += 40;
      return handler({ url, init }, calls.length);
    },
    now: () => clock,
    budget: { remaining: budget },
  };
  return { value, calls };
}

const redirect = (status: number, location: string) => new Response(null, { status, headers: { location } });

function result(outcome: Awaited<ReturnType<typeof runCheck>>) {
  if (outcome.kind !== "result") throw new Error(`expected a result, got a reject: ${outcome.reason}`);
  return outcome.result;
}

describe("the default verdict", () => {
  it.each([
    [200, "UP"],
    [204, "UP"],
    [301, "UP"],
    [399, "UP"],
    [429, "UP"],
    [400, "DOWN"],
    [404, "DOWN"],
    [500, "DOWN"],
    [503, "DOWN"],
  ])("status %i is %s", async (code, expected) => {
    // follow_redirects off so a 3xx is the answer rather than a hop
    const d = deps(() => new Response(code === 204 ? null : "x", { status: code }));
    const r = result(await runCheck(make({ follow_redirects: false }), d.value));
    expect(r.status).toBe(expected);
    expect(r.type).toBe("REALTIME");
    expect(r.error_message).toBeUndefined();
  });

  it("measures latency to the end of the exchange", async () => {
    const d = deps(() => new Response("ok"));
    expect(result(await runCheck(make(), d.value)).latency).toBe(40);
  });

  it("echoes the id, tag and minute it was given", async () => {
    const d = deps(() => new Response("ok"));
    const outcome = await runCheck(make({}, { id: "abc", monitor_tag: "api", ts: 123 }), d.value);
    expect(outcome).toMatchObject({ id: "abc", monitor_tag: "api", ts: 123, kind: "result" });
  });

  it("sends the configured method, body and headers", async () => {
    const d = deps(() => new Response("ok"));
    await runCheck(
      make({
        method: "post",
        body: '{"a":1}',
        headers: [
          { key: "X-Token", value: "t" },
          { key: " ", value: "skipped" },
        ],
      }),
      d.value,
    );
    const init = d.calls[0].init;
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"a":1}');
    expect((init.headers as Headers).get("x-token")).toBe("t");
    expect((init.headers as Headers).get("user-agent")).toBe("Kener/fleet");
    expect(init.redirect).toBe("manual");
  });
});

describe("what the fleet will not approximate", () => {
  it("rejects a monitor type that is not API", async () => {
    const d = deps(() => new Response("ok"));
    const outcome = await runCheck(make({}, { monitor_type: "PING" }), d.value);
    expect(outcome).toMatchObject({ kind: "reject", reason: "the fleet cannot run PING monitors" });
    expect(d.calls).toHaveLength(0);
  });

  it("rejects a monitor with no configuration", async () => {
    const d = deps(() => new Response("ok"));
    const outcome = await runCheck({ ...make(), type_data: null }, d.value);
    expect(outcome.kind).toBe("reject");
  });

  it("accepts the default eval whatever its whitespace", async () => {
    const d = deps(() => new Response("ok"));
    const spaced = `\n  ${DefaultAPIEval.replace(/\n/g, "\n   ")}  `;
    expect((await runCheck(make({ eval: spaced }), d.value)).kind).toBe("result");
  });

  it.each([
    ["a custom eval", { eval: "async function () { return { status: 'UP', latency: 1 } }" }],
    ["self-signed certificates", { allowSelfSignedCert: true }],
    ["a proxy", { proxy: "http://proxy:3128" }],
    ["forced HTTP/2", { http_version: "2" }],
    ["a pinned TLS version", { tls_min_version: "TLSv1.3" }],
    ["a client certificate", { client_cert: "pem" }],
    ["a client key", { client_key: "pem" }],
  ])("rejects %s", async (_name, option) => {
    const d = deps(() => new Response("ok"));
    const outcome = await runCheck(make(option), d.value);
    expect(outcome.kind).toBe("reject");
    expect(d.calls).toHaveLength(0);
  });

  it("does not reject options that are present but empty", async () => {
    const d = deps(() => new Response("ok"));
    const outcome = await runCheck(
      make({ eval: "", proxy: "  ", client_cert: "", allowSelfSignedCert: false, http_version: "1.1" }),
      d.value,
    );
    expect(outcome.kind).toBe("result");
  });

  it.each(["GET", "HEAD"])("rejects a body on %s, which a Worker cannot send", async (method) => {
    const d = deps(() => new Response("ok"));
    expect((await runCheck(make({ method, body: "x" }), d.value)).kind).toBe("reject");
  });
});

describe("a monitor that is simply down", () => {
  it("records an invalid URL as DOWN with the reason, not a reject", async () => {
    const d = deps(() => new Response("ok"));
    const r = result(await runCheck(make({ url: "not a url" }), d.value));
    expect(r).toMatchObject({ status: "DOWN", type: "ERROR" });
    expect(d.calls).toHaveLength(0);
  });

  it("records a non-http scheme as DOWN", async () => {
    const d = deps(() => new Response("ok"));
    const r = result(await runCheck(make({ url: "ftp://example.com/" }), d.value));
    expect(r.status).toBe("DOWN");
    expect(r.error_message).toContain("ftp:");
    expect(d.calls).toHaveLength(0);
  });

  it("records a network failure as DOWN with its message", async () => {
    const d = deps(() => {
      throw new TypeError("connection refused");
    });
    const r = result(await runCheck(make(), d.value));
    expect(r).toMatchObject({ status: "DOWN", type: "REALTIME", error_message: "connection refused" });
  });

  it("records a timeout as DOWN of type TIMEOUT", async () => {
    const d = deps(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          (call.init.signal as AbortSignal).addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const r = result(await runCheck(make({ timeout: 20 }), d.value));
    expect(r).toMatchObject({ status: "DOWN", type: "TIMEOUT", error_message: "Request timed out" });
  });

  it("never waits longer than the assignment allows", async () => {
    const d = deps(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          (call.init.signal as AbortSignal).addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const r = result(await runCheck(make({ timeout: 60_000 }, { timeout_ms: 20 }), d.value));
    expect(r.type).toBe("TIMEOUT");
  });
});

describe("redirects", () => {
  it("follows a redirect and judges the last response", async () => {
    const d = deps((_c, n) => (n === 1 ? redirect(301, "/moved") : new Response("ok")));
    const r = result(await runCheck(make(), d.value));
    expect(r.status).toBe("UP");
    expect(d.calls.map((c) => c.url)).toEqual(["https://example.com/", "https://example.com/moved"]);
  });

  it("returns the redirect itself when following is off", async () => {
    const d = deps(() => redirect(302, "/elsewhere"));
    const r = result(await runCheck(make({ follow_redirects: false }), d.value));
    expect(r.status).toBe("UP");
    expect(d.calls).toHaveLength(1);
  });

  it("fails after max_redirects hops", async () => {
    const d = deps(() => redirect(302, "/again"));
    const r = result(await runCheck(make({ max_redirects: 2 }), d.value));
    expect(r).toMatchObject({ status: "DOWN", error_message: "Maximum number of redirects exceeded" });
    expect(d.calls).toHaveLength(3);
  });

  it("turns a POST into a GET without a body on 302 and 303", async () => {
    for (const code of [302, 303]) {
      const d = deps((_c, n) => (n === 1 ? redirect(code, "/next") : new Response("ok")));
      await runCheck(make({ method: "POST", body: "x" }), d.value);
      expect(d.calls[1].init.method).toBe("GET");
      expect(d.calls[1].init.body).toBeUndefined();
    }
  });

  it("keeps the method and body on 307 and 308", async () => {
    for (const code of [307, 308]) {
      const d = deps((_c, n) => (n === 1 ? redirect(code, "/next") : new Response("ok")));
      await runCheck(make({ method: "POST", body: "x" }), d.value);
      expect(d.calls[1].init.method).toBe("POST");
      expect(d.calls[1].init.body).toBe("x");
    }
  });

  it("drops credentials when the redirect leaves the origin, and keeps them within it", async () => {
    const headers = [
      { key: "Authorization", value: "Bearer s" },
      { key: "Cookie", value: "a=b" },
      { key: "X-Trace", value: "1" },
    ];
    const away = deps((_c, n) => (n === 1 ? redirect(302, "https://other.example/") : new Response("ok")));
    await runCheck(make({ headers }), away.value);
    const hop = away.calls[1].init.headers as Headers;
    expect(hop.get("authorization")).toBeNull();
    expect(hop.get("cookie")).toBeNull();
    expect(hop.get("x-trace")).toBe("1");

    const within = deps((_c, n) => (n === 1 ? redirect(302, "/same") : new Response("ok")));
    await runCheck(make({ headers }), within.value);
    expect((within.calls[1].init.headers as Headers).get("authorization")).toBe("Bearer s");
  });

  it("stops at a redirect to a scheme it cannot fetch", async () => {
    const d = deps(() => redirect(302, "ftp://example.com/"));
    const r = result(await runCheck(make(), d.value));
    expect(r.status).toBe("DOWN");
    expect(r.error_message).toContain("ftp:");
  });

  it("treats a redirect without a Location as the answer", async () => {
    const d = deps(() => new Response(null, { status: 302 }));
    expect(result(await runCheck(make(), d.value)).status).toBe("UP");
  });
});

describe("the subrequest budget", () => {
  it("rejects, rather than reports DOWN, when a hop would exceed the budget", async () => {
    const d = deps((_c, n) => (n === 1 ? redirect(302, "/next") : new Response("ok")), 1);
    const outcome = await runCheck(make(), d.value);
    expect(outcome.kind).toBe("reject");
    expect(d.calls).toHaveLength(1);
  });

  it("is shared by every check in a batch and never goes negative", async () => {
    const d = deps(() => new Response("ok"), 3);
    const outcomes = await runChecks(
      [1, 2, 3, 4, 5].map((n) => make({}, { id: `c${n}` })),
      d.value,
    );
    expect(outcomes.filter((o) => o.kind === "result")).toHaveLength(3);
    expect(outcomes.filter((o) => o.kind === "reject")).toHaveLength(2);
    expect(d.value.budget.remaining).toBe(0);
    expect(d.calls).toHaveLength(3);
  });

  it("runs a batch together", async () => {
    const order: string[] = [];
    const d = deps(async (call) => {
      order.push(`start ${call.url}`);
      await new Promise((r) => setTimeout(r, 10));
      order.push(`end ${call.url}`);
      return new Response("ok");
    });
    await runChecks(
      [make({ url: "https://a.example/" }, { id: "a" }), make({ url: "https://b.example/" }, { id: "b" })],
      d.value,
    );
    expect(order.slice(0, 2).every((line) => line.startsWith("start"))).toBe(true);
  });
});

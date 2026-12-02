import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import ApiCall from "./apiCall";
import type { ApiMonitor } from "../types/monitor";

// KENER-76 against a real listener: an h2c server that speaks only HTTP/2.
// The eval sandbox is not under test; a 200 is UP.
vi.mock("./evalSandbox.js", () => ({
  RunMonitorEval: async (_code: string, [statusCode, latency]: [number, number]) => ({
    status: statusCode === 200 ? "UP" : "DOWN",
    latency,
  }),
}));

const seen: string[] = [];
let server: http2.Http2Server;
let url: string;
const savedEnv = { ...process.env };

beforeAll(async () => {
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) delete process.env[key];
  server = http2.createServer((req, res) => {
    seen.push(req.httpVersion);
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`;
});

afterAll(async () => {
  process.env = { ...savedEnv };
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const monitor = (overrides: Record<string, unknown>): ApiMonitor =>
  ({ tag: "api-h2c", type_data: { url, method: "GET", timeout: 3000, ...overrides } }) as ApiMonitor;

describe("http_version 2", () => {
  it("reaches a server that speaks only HTTP/2", async () => {
    const result = await new ApiCall(monitor({ http_version: "2" })).execute();
    expect(result.error_message).toBe("");
    expect(result.status).toBe("UP");
    expect(seen).toEqual(["2.0"]);
  });

  it("is what makes the difference: HTTP/1.1 gets no answer from the same server", async () => {
    const result = await new ApiCall(monitor({})).execute();
    expect(result.status).toBe("DOWN");
    expect(seen).toEqual(["2.0"]);
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { MonitorRecordTyped } from "../../types/db.js";
import type { ProbeAgentRecord } from "../../db/repositories/probes.js";
import { handleRequest, type FleetEnv } from "../../../../../probe-worker/src/index.js";
import { RegionProbe } from "../../../../../probe-worker/src/region.js";

/**
 * Kener's dispatch against the Worker's own code, with nothing mocked between
 * them: the frame, the batch, the signature both ways, the entry Worker, the
 * region object and the HTTP check. Only the network and the database are fake.
 */

const SECRET = "k".repeat(32);
const WORKER = "https://fleet.example";

const row: ProbeAgentRecord = {
  id: 1,
  org_id: 1,
  name: "Frankfurt",
  region_id: 3,
  weight: 1,
  token_hash: "fleet:x",
  token_hint: null,
  transport: "FLEET",
  fleet_hint: "weur",
  status: "ACTIVE",
  connection_state: "DISCONNECTED",
  agent_version: null,
  capabilities: '["API"]',
  last_seen_at: null,
  created_at: 0,
  updated_at: 0,
};

let workerSecret = SECRET;
const targets: Array<{ url: string; authorization: string | null }> = [];

vi.mock("../../db/db.js", () => ({
  default: {
    getProbeAgentById: async () => row,
    setProbeAgentConnection: async () => 1,
  },
}));
vi.mock("../../controllers/siteDataController.js", () => ({ GetSiteDataByKey: vi.fn() }));
vi.mock("./config.js", () => ({ loadFleetCredentials: async () => ({ url: WORKER, secret: SECRET }) }));

const { fleetConnectionFor, resetFleetConnections } = await import("./connection.js");
const { runOnProbe } = await import("../dispatch.js");

const env: FleetEnv = {
  get KENER_FLEET_SECRET() {
    return workerSecret;
  },
  REGION_PROBE: {
    idFromName: (name) => name,
    get: () => new RegionProbe(null, {}),
  },
};

function monitor(tag: string, typeData: Record<string, unknown>): MonitorRecordTyped {
  return { tag, monitor_type: "API", type_data: { timeout: 1000, ...typeData } } as unknown as MonitorRecordTyped;
}

async function run(subject: MonitorRecordTyped) {
  const connection = await fleetConnectionFor(row.id);
  if (!connection) throw new Error("expected a connection");
  return runOnProbe(connection, subject, 100);
}

beforeEach(() => {
  resetFleetConnections();
  workerSecret = SECRET;
  targets.length = 0;
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    if (input.startsWith(WORKER)) return handleRequest(new Request(input, init), env, Math.floor(Date.now() / 1000));
    targets.push({ url: input, authorization: new Headers(init.headers).get("authorization") });
    return new Response("body", { status: input.endsWith("/broken") ? 500 : 200 });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a check from Kener to the Worker and back", () => {
  it("runs the monitor's request in the Worker and returns its verdict", async () => {
    const headers = [{ key: "Authorization", value: "Bearer abc" }];
    const result = await run(monitor("up", { url: "https://target.example/ok", headers }));

    expect(result).toMatchObject({ status: "UP", type: "REALTIME" });
    expect(targets).toEqual([{ url: "https://target.example/ok", authorization: "Bearer abc" }]);
  });

  it("reports a failing target as DOWN", async () => {
    const result = await run(monitor("down", { url: "https://target.example/broken" }));
    expect(result).toMatchObject({ status: "DOWN" });
  });

  it("hands back what the Worker cannot run, so it is checked locally", async () => {
    const result = await run(monitor("eval", { url: "https://target.example/ok", eval: "(() => 1)" }));

    expect(result).toBeNull();
    expect(targets).toEqual([]);
  });

  it("runs nothing when the two keys differ", async () => {
    workerSecret = "z".repeat(32);
    const result = await run(monitor("up", { url: "https://target.example/ok" }));

    expect(result).toBeNull();
    expect(targets).toEqual([]);
  });
});

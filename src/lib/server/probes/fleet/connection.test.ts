import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { MonitorRecordTyped } from "../../types/db.js";
import type { ProbeAgentRecord } from "../../db/repositories/probes.js";
import type { FleetRequest, FleetResponse, FleetOutcome } from "./wire.js";

const fake = {
  getProbeAgentById: vi.fn<(id: number) => Promise<ProbeAgentRecord | undefined>>(),
  setProbeAgentConnection: vi.fn<(id: number, patch: Record<string, unknown>) => Promise<number>>(),
  loadFleetCredentials: vi.fn<(orgId: number) => Promise<{ url: string; secret: string } | null>>(),
  callFleet:
    vi.fn<
      (options: { url: string; secret: string; request: FleetRequest; timeoutMs: number }) => Promise<FleetResponse>
    >(),
  push: vi.fn<(tag: string, ts: number, result: unknown, regionId: number) => Promise<void>>(),
  emitProbeEvent: vi.fn<(agent: { id: number }, type: string, payload?: Record<string, unknown>) => Promise<void>>(),
};

vi.mock("../../db/db.js", () => ({
  default: {
    getProbeAgentById: (id: number) => fake.getProbeAgentById(id),
    setProbeAgentConnection: (id: number, patch: Record<string, unknown>) => fake.setProbeAgentConnection(id, patch),
    getProbeTargetsForMonitor: vi.fn(),
  },
}));
vi.mock("../../controllers/siteDataController.js", () => ({ GetSiteDataByKey: vi.fn() }));
vi.mock("../session.js", () => ({
  emitProbeEvent: (agent: { id: number }, type: string, payload?: Record<string, unknown>) =>
    fake.emitProbeEvent(agent, type, payload),
}));
vi.mock("./config.js", () => ({ loadFleetCredentials: (orgId: number) => fake.loadFleetCredentials(orgId) }));
vi.mock("./client.js", () => ({
  callFleet: (options: Parameters<typeof fake.callFleet>[0]) => fake.callFleet(options),
}));
vi.mock("../../queues/monitorResponseQueue.js", () => ({
  default: {
    push: (tag: string, ts: number, result: unknown, regionId: number) => fake.push(tag, ts, result, regionId),
  },
}));

const {
  fleetConnectionFor,
  resetFleetConnections,
  dropFleetConnection,
  forgetFleetAgent,
  BATCH_WINDOW_MS,
  OFFLINE_EVENT_AFTER_MS,
} = await import("./connection.js");
const { runOnProbe, dispatchSample } = await import("../dispatch.js");
const { MAX_CHECKS_PER_REQUEST } = await import("./wire.js");

function agent(overrides: Partial<ProbeAgentRecord> = {}): ProbeAgentRecord {
  return {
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
    ...overrides,
  };
}

function monitor(tag = "api"): MonitorRecordTyped {
  return {
    tag,
    monitor_type: "API",
    type_data: { url: "https://example.com", timeout: 1000 },
  } as unknown as MonitorRecordTyped;
}

function up(id: string, tag = "api", ts = 100): FleetOutcome {
  return { id, monitor_tag: tag, ts, kind: "result", result: { status: "UP", latency: 12, type: "REALTIME" } };
}

/** Echoes an outcome per check, built by `make`, under the hint the check was sent to. */
function answerWith(
  make: (check: { id: string; monitor_tag: string; ts: number }, hint: string) => FleetOutcome | null,
) {
  fake.callFleet.mockImplementation(async ({ request }) => ({
    v: 1,
    id: request.id,
    regions: request.regions.map((region) => ({
      hint: region.hint,
      outcomes: region.checks.map((check) => make(check, region.hint)).filter((o): o is FleetOutcome => o !== null),
    })),
  }));
}

async function connect(row = agent()) {
  fake.getProbeAgentById.mockResolvedValue(row);
  const connection = await fleetConnectionFor(row.id);
  if (!connection) throw new Error("expected a connection");
  return connection;
}

beforeEach(() => {
  vi.useFakeTimers();
  resetFleetConnections();
  for (const spy of Object.values(fake)) spy.mockReset();
  fake.loadFleetCredentials.mockResolvedValue({ url: "https://fleet.example", secret: "k".repeat(32) });
  fake.setProbeAgentConnection.mockResolvedValue(1);
  fake.push.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("fleetConnectionFor", () => {
  it("is undefined for an agent that is not a fleet region", async () => {
    fake.getProbeAgentById.mockResolvedValue(agent({ transport: "WS" }));
    expect(await fleetConnectionFor(1)).toBeUndefined();
  });

  it("is undefined for a switched-off agent, a missing row and an unknown hint", async () => {
    fake.getProbeAgentById.mockResolvedValue(agent({ status: "DISABLED" }));
    expect(await fleetConnectionFor(1)).toBeUndefined();

    resetFleetConnections();
    fake.getProbeAgentById.mockResolvedValue(undefined);
    expect(await fleetConnectionFor(1)).toBeUndefined();

    resetFleetConnections();
    fake.getProbeAgentById.mockResolvedValue(agent({ fleet_hint: "mars" }));
    expect(await fleetConnectionFor(1)).toBeUndefined();
  });

  it("is undefined while no Worker is configured, so the monitor is checked locally", async () => {
    fake.getProbeAgentById.mockResolvedValue(agent());
    fake.loadFleetCredentials.mockResolvedValue(null);
    expect(await fleetConnectionFor(1)).toBeUndefined();
  });

  it("returns the same connection while the row is fresh, and reads it again once dropped", async () => {
    const first = await connect();
    expect(await fleetConnectionFor(1)).toBe(first);
    expect(fake.getProbeAgentById).toHaveBeenCalledTimes(1);

    dropFleetConnection(1);
    const second = await fleetConnectionFor(1);
    expect(second).not.toBe(first);
    expect(fake.getProbeAgentById).toHaveBeenCalledTimes(2);
  });
});

describe("a fleet connection run through the ordinary dispatch", () => {
  it("sends everything queued in one window as one signed request, grouped by location", async () => {
    const frankfurt = await connect(agent({ id: 1, fleet_hint: "weur" }));
    const sydney = await connect(agent({ id: 2, fleet_hint: "oc", region_id: 4 }));
    answerWith((check) => up(check.id, check.monitor_tag, check.ts));

    const answers = Promise.all([
      runOnProbe(frankfurt, monitor("a"), 100),
      runOnProbe(frankfurt, monitor("b"), 100),
      runOnProbe(sydney, monitor("a"), 100),
    ]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    const results = await answers;

    expect(fake.callFleet).toHaveBeenCalledTimes(1);
    const { request, url, timeoutMs } = fake.callFleet.mock.calls[0][0];
    expect(url).toBe("https://fleet.example");
    expect(request.regions.map((r) => [r.hint, r.checks.length]).sort()).toEqual([
      ["oc", 1],
      ["weur", 2],
    ]);
    expect(timeoutMs).toBeGreaterThan(0);
    expect(results.map((r) => r?.status)).toEqual(["UP", "UP", "UP"]);
  });

  it("gives the Worker the monitor's own timeout, not the waiter's deadline", async () => {
    const connection = await connect();
    answerWith((check) => up(check.id, check.monitor_tag, check.ts));

    const answer = runOnProbe(connection, monitor(), 100);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await answer;

    const [check] = fake.callFleet.mock.calls[0][0].request.regions[0].checks;
    expect(check.timeout_ms).toBe(1000);
  });

  it("resolves a reject as null, which the worker reads as 'check it another way'", async () => {
    const connection = await connect();
    answerWith((check) => ({
      id: check.id,
      monitor_tag: check.monitor_tag,
      ts: check.ts,
      kind: "reject",
      reason: "custom eval",
    }));

    const answer = runOnProbe(connection, monitor(), 100);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(await answer).toBeNull();
  });

  it("resolves a check the Worker never answered as null", async () => {
    const connection = await connect();
    answerWith(() => null);

    const answer = runOnProbe(connection, monitor(), 100);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(await answer).toBeNull();
  });

  it("resolves everything as null when the call fails, and marks the agent offline", async () => {
    const connection = await connect();
    fake.callFleet.mockRejectedValue(new Error("the fleet answered 502"));

    const answers = Promise.all([runOnProbe(connection, monitor("a"), 100), runOnProbe(connection, monitor("b"), 100)]);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(await answers).toEqual([null, null]);
    expect(fake.setProbeAgentConnection).toHaveBeenCalledWith(1, { connection_state: "OFFLINE" });
  });

  it("records the agent as connected after an answer", async () => {
    const connection = await connect();
    answerWith((check) => up(check.id, check.monitor_tag, check.ts));

    const answer = runOnProbe(connection, monitor(), 100);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await answer;
    expect(fake.setProbeAgentConnection).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ connection_state: "CONNECTED" }),
    );
  });

  it("drops an answer for another monitor or minute rather than writing it", async () => {
    const connection = await connect();
    answerWith((check) => up(check.id, "someone-else", check.ts));

    const answer = runOnProbe(connection, monitor(), 100);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(await answer).toBeNull();

    answerWith((check) => up(check.id, check.monitor_tag, check.ts + 60));
    const later = runOnProbe(connection, monitor(), 200);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(await later).toBeNull();
  });

  it("drops an unusable result", async () => {
    const connection = await connect();
    answerWith((check) => ({
      id: check.id,
      monitor_tag: check.monitor_tag,
      ts: check.ts,
      kind: "result",
      result: { status: "", type: "REALTIME", latency: 1 },
    }));

    const answer = runOnProbe(connection, monitor(), 100);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(await answer).toBeNull();
  });

  it("ignores an outcome filed under a location the check was not sent to", async () => {
    const connection = await connect(agent({ fleet_hint: "weur" }));
    fake.callFleet.mockImplementation(async ({ request }) => ({
      v: 1,
      id: request.id,
      regions: [
        {
          hint: "weur",
          outcomes: [],
        },
      ],
    }));

    const answer = runOnProbe(connection, monitor(), 100);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(await answer).toBeNull();
  });

  it("splits a request that exceeds the Worker's check limit", async () => {
    const connection = await connect();
    answerWith((check) => up(check.id, check.monitor_tag, check.ts));

    const answers = Array.from({ length: MAX_CHECKS_PER_REQUEST + 1 }, (_, i) =>
      runOnProbe(connection, monitor(`m${i}`), 100),
    );
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    const results = await Promise.all(answers);

    expect(fake.callFleet).toHaveBeenCalledTimes(2);
    expect(results.every((r) => r?.status === "UP")).toBe(true);
  });

  it("records a display-only sample at the region, since nobody awaits it", async () => {
    const connection = await connect(agent({ region_id: 3 }));
    answerWith((check) => up(check.id, check.monitor_tag, check.ts));

    dispatchSample(connection, monitor(), 100);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);

    expect(fake.push).toHaveBeenCalledWith("api", 100, expect.objectContaining({ status: "UP" }), 3);
  });

  it("does not record an awaited result, because the worker writes the merged row", async () => {
    const connection = await connect(agent({ region_id: 3 }));
    answerWith((check) => up(check.id, check.monitor_tag, check.ts));

    const answer = runOnProbe(connection, monitor(), 100);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await answer;
    expect(fake.push).not.toHaveBeenCalled();
  });

  it("does not record a sample at region 0, which is the computed verdict", async () => {
    const connection = await connect(agent({ region_id: 0 }));
    answerWith((check) => up(check.id, check.monitor_tag, check.ts));

    dispatchSample(connection, monitor(), 100);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    expect(fake.push).not.toHaveBeenCalled();
  });

  it("fails the checks when the Worker was removed between queueing and sending", async () => {
    const connection = await connect();
    const answer = runOnProbe(connection, monitor(), 100);
    fake.loadFleetCredentials.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);

    expect(await answer).toBeNull();
    expect(fake.callFleet).not.toHaveBeenCalled();
  });
});

describe("the events a fleet region raises", () => {
  /** One check, answered or not, then `after` ms pass. */
  async function call(ok: boolean, after = 0) {
    if (ok) answerWith((check) => up(check.id, check.monitor_tag, check.ts));
    else fake.callFleet.mockRejectedValue(new Error("unreachable"));
    const connection = await connect();
    const answer = runOnProbe(connection, monitor(), 100);
    await vi.advanceTimersByTimeAsync(BATCH_WINDOW_MS);
    await answer;
    await vi.advanceTimersByTimeAsync(after);
  }

  const raised = () => fake.emitProbeEvent.mock.calls.map(([, type]) => type);

  it("raises nothing for one failed call or for ordinary answers", async () => {
    await call(true);
    await call(false);
    await call(true, OFFLINE_EVENT_AFTER_MS);
    await call(true);
    expect(raised()).toEqual([]);
  });

  it("raises probe.offline once when calls keep failing, and probe.connected on recovery", async () => {
    await call(false, OFFLINE_EVENT_AFTER_MS);
    await call(false, OFFLINE_EVENT_AFTER_MS);
    await call(false);
    expect(raised()).toEqual(["probe.offline"]);
    expect(fake.emitProbeEvent.mock.calls[0][2]).toEqual({ silent_for_seconds: expect.any(Number) });

    await call(true);
    await call(true);
    expect(raised()).toEqual(["probe.offline", "probe.connected"]);
  });

  it("writes the row again after an agent is forgotten, though its state did not change", async () => {
    await call(true);
    await call(true);
    expect(fake.setProbeAgentConnection).toHaveBeenCalledTimes(1);

    forgetFleetAgent(1);
    await call(true);
    expect(fake.setProbeAgentConnection).toHaveBeenCalledTimes(2);
  });
});

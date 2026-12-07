import { describe, it, expect, beforeEach, vi } from "vitest";

const fake = {
  getProbeFleetConfig: vi.fn<() => Promise<unknown>>(),
  deleteProbeFleetConfig: vi.fn<() => Promise<number>>(),
  getProbeAgents: vi.fn<() => Promise<unknown[]>>(),
  getProbeAgentById: vi.fn<(id: number) => Promise<unknown>>(),
  updateProbeAgent: vi.fn<(id: number, patch: Record<string, unknown>) => Promise<number>>(),
  deleteProbeAgent: vi.fn<(id: number) => Promise<number>>(),
  setProbeAgentConnection: vi.fn<(id: number, patch: Record<string, unknown>) => Promise<number>>(),
  callFleet: vi.fn<(options: { url: string; secret: string; request: { regions: unknown[] } }) => Promise<unknown>>(),
  dropFleetConnection: vi.fn<(id: number) => void>(),
  forgetFleetAgent: vi.fn<(id: number) => void>(),
};

const none = async () => [];

vi.mock("$lib/server/db/db.js", () => ({
  default: {
    getProbeFleetConfig: () => fake.getProbeFleetConfig(),
    deleteProbeFleetConfig: () => fake.deleteProbeFleetConfig(),
    getProbeAgents: () => fake.getProbeAgents(),
    getProbeAgentById: (id: number) => fake.getProbeAgentById(id),
    updateProbeAgent: (id: number, patch: Record<string, unknown>) => fake.updateProbeAgent(id, patch),
    deleteProbeAgent: (id: number) => fake.deleteProbeAgent(id),
    setProbeAgentConnection: (id: number, patch: Record<string, unknown>) => fake.setProbeAgentConnection(id, patch),
    getProbeAssignments: none,
    getAssignableRegions: none,
    getMonitors: none,
    getMergeRegions: none,
    getProbeRegionRules: none,
    getMonitorRegionOverrides: none,
  },
}));
vi.mock("$lib/server/probes/fleet/client.js", () => ({
  callFleet: (options: Parameters<typeof fake.callFleet>[0]) => fake.callFleet(options),
}));
vi.mock("$lib/server/probes/fleet/connection.js", () => ({
  dropFleetConnection: (id: number) => fake.dropFleetConnection(id),
  forgetFleetAgent: (id: number) => fake.forgetFleetAgent(id),
}));
vi.mock("$lib/server/probes/wsServer.js", () => ({ configuredPort: () => 4000 }));
vi.mock("$lib/server/controllers/siteDataController.js", () => ({ GetSiteDataByKey: async () => null }));
vi.mock("$lib/server/regions/mapData.js", () => ({ regionMapForFleet: async () => ({}) }));

const { default: getProbeFleet } = await import("./getProbeFleet.js");
const { default: testProbeFleet } = await import("./testProbeFleet.js");
const { default: deleteProbeFleet } = await import("./deleteProbeFleet.js");
const { default: updateProbeAgent } = await import("./updateProbeAgent.js");
const { default: deleteProbeAgent } = await import("./deleteProbeAgent.js");
const { sealFleetSecret } = await import("$lib/server/probes/fleet/config.js");

const KEY = "a-long-shared-signing-key";
const config = { url: "https://fleet.example", ...sealFleetSecret(KEY) };

const run = <T>(action: { handler: (data: never, context: never) => Promise<T> }, data: Record<string, unknown> = {}) =>
  action.handler(data as never, {} as never);

const fleetRow = {
  id: 7,
  name: "Frankfurt",
  region_id: 3,
  transport: "FLEET",
  fleet_hint: "weur",
  status: "ACTIVE",
  connection_state: "CONNECTED",
  capabilities: '["API"]',
  token_hash: "fleet:x",
  token_hint: null,
};
const daemonRow = { ...fleetRow, id: 8, transport: "WS", fleet_hint: null, token_hint: "abcd" };

beforeEach(() => {
  for (const spy of Object.values(fake)) spy.mockReset();
  fake.getProbeFleetConfig.mockResolvedValue(config);
  fake.getProbeAgents.mockResolvedValue([fleetRow, daemonRow]);
  fake.deleteProbeFleetConfig.mockResolvedValue(1);
  fake.updateProbeAgent.mockResolvedValue(1);
  fake.deleteProbeAgent.mockResolvedValue(1);
});

describe("getProbeFleet", () => {
  it("describes the Worker without sending the key or its ciphertext", async () => {
    const result = await run(getProbeFleet);

    expect(result.fleet).toMatchObject({ configured: true, url: config.url, secret_hint: config.secret_hint });
    expect(result.fleet.location_hints).toContain("weur");
    expect(JSON.stringify(result)).not.toContain(config.secret_encrypted);
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain("fleet:x");
  });

  it("says nothing is configured when there is no Worker", async () => {
    fake.getProbeFleetConfig.mockResolvedValue(undefined);
    const result = await run(getProbeFleet);
    expect(result.fleet).toMatchObject({ configured: false, url: null, secret_hint: null });
  });

  it("gives each agent its transport, and a fleet region no socket to be live", async () => {
    const result = await run(getProbeFleet);
    expect(result.agents.map((a) => [a.transport, a.fleet_hint, a.live])).toEqual([
      ["FLEET", "weur", null],
      ["WS", null, false],
    ]);
  });
});

describe("testProbeFleet", () => {
  it("calls the saved Worker with no checks and the opened key", async () => {
    fake.callFleet.mockResolvedValue({});

    expect(await run(testProbeFleet)).toMatchObject({ ok: true });
    expect(fake.callFleet.mock.calls[0][0]).toMatchObject({ url: config.url, secret: KEY });
    expect(fake.callFleet.mock.calls[0][0].request.regions).toEqual([]);
  });

  it("answers with the reason when the call fails", async () => {
    fake.callFleet.mockRejectedValue(new Error("the fleet answered 401"));
    expect(await run(testProbeFleet)).toEqual({ ok: false, error: "the fleet answered 401" });
  });

  it("says the stored key cannot be read, not that no Worker is saved", async () => {
    fake.getProbeFleetConfig.mockResolvedValue({ ...config, secret_encrypted: "v1.unreadable" });

    expect(await run(testProbeFleet)).toEqual({ ok: false, error: expect.stringMatching(/cannot be read/) });
    expect(fake.callFleet).not.toHaveBeenCalled();
  });

  it("is a 404 when no Worker is saved", async () => {
    fake.getProbeFleetConfig.mockResolvedValue(undefined);
    await expect(run(testProbeFleet)).rejects.toThrow(/No fleet Worker/);
  });
});

describe("deleteProbeFleet", () => {
  it("marks the fleet regions disconnected and leaves daemons alone", async () => {
    expect(await run(deleteProbeFleet)).toEqual({ deleted: true });
    expect(fake.setProbeAgentConnection.mock.calls).toEqual([[7, { connection_state: "DISCONNECTED" }]]);
    expect(fake.forgetFleetAgent.mock.calls).toEqual([[7]]);
  });

  it("says when there was nothing to delete", async () => {
    fake.deleteProbeFleetConfig.mockResolvedValue(0);
    expect(await run(deleteProbeFleet)).toEqual({ deleted: false });
  });
});

describe("a changed or removed agent", () => {
  it("drops a fleet region's cached connection on an update", async () => {
    fake.getProbeAgentById.mockResolvedValue(fleetRow);

    await run(updateProbeAgent, { id: 7, status: "DISABLED" });

    expect(fake.updateProbeAgent).toHaveBeenCalledWith(7, { status: "DISABLED" });
    expect(fake.dropFleetConnection).toHaveBeenCalledWith(7);
  });

  it("leaves the fleet cache alone for a daemon", async () => {
    fake.getProbeAgentById.mockResolvedValue(daemonRow);
    await run(updateProbeAgent, { id: 8, name: "Hamburg" });
    expect(fake.dropFleetConnection).not.toHaveBeenCalled();
  });

  it("forgets a deleted agent", async () => {
    expect(await run(deleteProbeAgent, { id: 7 })).toEqual({ deleted: true });
    expect(fake.forgetFleetAgent).toHaveBeenCalledWith(7);
  });
});

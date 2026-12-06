import { describe, it, expect, beforeEach, vi } from "vitest";

const fake = {
  getProbeFleetConfig: vi.fn<() => Promise<unknown>>(),
  createProbeAgent: vi.fn<(data: Record<string, unknown>) => Promise<number>>(),
  getProbeAgentById: vi.fn<(id: number) => Promise<unknown>>(),
  updateProbeAgent: vi.fn(),
};

vi.mock("$lib/server/db/db.js", () => ({
  default: {
    getProbeFleetConfig: () => fake.getProbeFleetConfig(),
    createProbeAgent: (data: Record<string, unknown>) => fake.createProbeAgent(data),
    getProbeAgentById: (id: number) => fake.getProbeAgentById(id),
    updateProbeAgent: (...args: unknown[]) => fake.updateProbeAgent(...args),
    regionCodeExists: vi.fn(),
    createRegion: vi.fn(),
  },
}));

const { default: create } = await import("./createProbeAgent.js");
const { default: rotate } = await import("./rotateProbeAgentToken.js");
const ctx = {} as never;

beforeEach(() => {
  for (const spy of Object.values(fake)) spy.mockReset();
  fake.createProbeAgent.mockResolvedValue(9);
});

describe("createProbeAgent as a fleet region", () => {
  it("makes a FLEET agent that runs HTTP checks only, with no token", async () => {
    fake.getProbeFleetConfig.mockResolvedValue({ url: "https://fleet.example" });

    const result = await create.handler({ name: "Frankfurt", region_id: 3, fleet_hint: "weur" } as never, ctx);

    expect(result).toEqual({ id: 9, token: null });
    const saved = fake.createProbeAgent.mock.calls[0][0];
    expect(saved).toMatchObject({
      name: "Frankfurt",
      region_id: 3,
      transport: "FLEET",
      fleet_hint: "weur",
      token_hint: null,
      capabilities: '["API"]',
    });
    // A placeholder no token hashes to, and different for every row.
    expect(String(saved.token_hash)).toMatch(/^fleet:[0-9a-f]{32}$/);
  });

  it("refuses an unknown location", async () => {
    fake.getProbeFleetConfig.mockResolvedValue({ url: "https://fleet.example" });
    await expect(create.handler({ name: "x", region_id: 3, fleet_hint: "mars" } as never, ctx)).rejects.toThrow(
      /fleet_hint must be one of/,
    );
    expect(fake.createProbeAgent).not.toHaveBeenCalled();
  });

  it("asks for the Worker to be saved first", async () => {
    fake.getProbeFleetConfig.mockResolvedValue(undefined);
    await expect(create.handler({ name: "x", region_id: 3, fleet_hint: "weur" } as never, ctx)).rejects.toThrow(
      /Save the fleet Worker/,
    );
  });
});

describe("rotateProbeAgentToken", () => {
  it("refuses a fleet region, which has no token", async () => {
    fake.getProbeAgentById.mockResolvedValue({ id: 9, transport: "FLEET" });
    await expect(rotate.handler({ id: 9 } as never, ctx)).rejects.toThrow(/no token/);
    expect(fake.updateProbeAgent).not.toHaveBeenCalled();
  });
});

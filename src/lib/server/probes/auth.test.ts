import { describe, it, expect, vi } from "vitest";

const fake = { find: vi.fn() };
vi.mock("../db/db.js", () => ({ default: { findProbeAgentByTokenHash: (h: string) => fake.find(h) } }));
vi.mock("../controllers/commonController.js", () => ({ CreateHash: (v: string) => `hash:${v}` }));

const { authenticateProbe } = await import("./auth.js");

describe("authenticateProbe", () => {
  it("accepts the daemon holding the token", async () => {
    fake.find.mockResolvedValue({ id: 1, token_hash: "hash:t", status: "ACTIVE", transport: "WS" });
    expect(await authenticateProbe("t")).toMatchObject({ ok: true });
  });

  it("accepts a row from before the transport column existed", async () => {
    fake.find.mockResolvedValue({ id: 1, token_hash: "hash:t", status: "ACTIVE" });
    expect(await authenticateProbe("t")).toMatchObject({ ok: true });
  });

  it("refuses a fleet region even when its placeholder hash is presented", async () => {
    fake.find.mockResolvedValue({ id: 2, token_hash: "hash:fleet:x", status: "ACTIVE", transport: "FLEET" });
    expect(await authenticateProbe("fleet:x")).toEqual({ ok: false, reason: "unknown" });
  });

  it("still refuses a disabled daemon as disabled", async () => {
    fake.find.mockResolvedValue({ id: 1, token_hash: "hash:t", status: "DISABLED", transport: "WS" });
    expect(await authenticateProbe("t")).toEqual({ ok: false, reason: "disabled" });
  });
});

import { describe, it, expect, beforeEach, vi } from "vitest";

const fake = {
  getProbeFleetConfig: vi.fn<() => Promise<unknown>>(),
  setProbeFleetConfig: vi.fn<(data: Record<string, unknown>) => Promise<void>>(),
  checkWebhookUrl: vi.fn<(url: string) => Promise<{ allowed: boolean; reason: string | null }>>(),
};

vi.mock("$lib/server/db/db.js", () => ({
  default: {
    getProbeFleetConfig: () => fake.getProbeFleetConfig(),
    setProbeFleetConfig: (data: Record<string, unknown>) => fake.setProbeFleetConfig(data),
  },
}));
vi.mock("$lib/server/notification/webhook_delivery.js", () => ({
  checkWebhookUrl: (url: string) => fake.checkWebhookUrl(url),
}));

const { default: action } = await import("./setProbeFleet.js");
const { open } = await import("$lib/server/crypto/secretBox.js");
const { FLEET_SECRET_PURPOSE, sealFleetSecret } = await import("$lib/server/probes/fleet/config.js");

const KEY = "a-long-shared-signing-key";
const run = (data: Record<string, unknown>) => action.handler(data as never);

beforeEach(() => {
  for (const spy of Object.values(fake)) spy.mockReset();
  fake.getProbeFleetConfig.mockResolvedValue(undefined);
  fake.setProbeFleetConfig.mockResolvedValue(undefined);
  fake.checkWebhookUrl.mockResolvedValue({ allowed: true, reason: null });
});

describe("setProbeFleet", () => {
  it("stores the origin and the sealed key, and returns only a hint of it", async () => {
    const result = await run({ url: "https://fleet.example.workers.dev/", secret: KEY });

    expect(result).toEqual({ url: "https://fleet.example.workers.dev", secret_hint: "…" + KEY.slice(-4) });
    const saved = fake.setProbeFleetConfig.mock.calls[0][0];
    expect(saved.url).toBe("https://fleet.example.workers.dev");
    expect(String(saved.secret_encrypted)).not.toContain(KEY);
    expect(open(String(saved.secret_encrypted), FLEET_SECRET_PURPOSE)).toBe(KEY);
  });

  it.each([
    "https://fleet.example/some/path",
    "https://fleet.example/?a=1",
    "https://fleet.example/#a",
    "https://user:pass@fleet.example",
  ])("refuses %s instead of cutting it down to the origin", async (url) => {
    await expect(run({ url, secret: KEY })).rejects.toThrow(/without a path/);
    expect(fake.setProbeFleetConfig).not.toHaveBeenCalled();
  });

  it("refuses a URL that is not https", async () => {
    await expect(run({ url: "http://fleet.example", secret: KEY })).rejects.toThrow(/https/);
    expect(fake.setProbeFleetConfig).not.toHaveBeenCalled();
  });

  it("refuses text that is not a URL", async () => {
    await expect(run({ url: "fleet", secret: KEY })).rejects.toThrow(/not valid/);
  });

  it("refuses a private address with the reason the check gave", async () => {
    fake.checkWebhookUrl.mockResolvedValue({ allowed: false, reason: "URL resolves to a private or loopback address" });
    await expect(run({ url: "https://fleet.internal", secret: KEY })).rejects.toThrow(/private/);
  });

  it("requires a key the first time", async () => {
    await expect(run({ url: "https://fleet.example" })).rejects.toThrow(/key is required/);
  });

  it("refuses a short key", async () => {
    await expect(run({ url: "https://fleet.example", secret: "short" })).rejects.toThrow(/at least/);
  });

  it("asks for the key again when the stored one no longer opens", async () => {
    fake.getProbeFleetConfig.mockResolvedValue({ secret_encrypted: "v1.unreadable", secret_hint: "…old" });

    await expect(run({ url: "https://other.example" })).rejects.toThrow(/cannot be read/);
    expect(fake.setProbeFleetConfig).not.toHaveBeenCalled();
  });

  it("keeps the stored key when only the URL changes", async () => {
    const stored = sealFleetSecret(KEY);
    fake.getProbeFleetConfig.mockResolvedValue({ ...stored, secret_hint: "…kept" });

    const result = await run({ url: "https://other.example" });

    expect(result).toEqual({ url: "https://other.example", secret_hint: "…kept" });
    expect(fake.setProbeFleetConfig).toHaveBeenCalledWith({
      url: "https://other.example",
      secret_encrypted: stored.secret_encrypted,
      secret_hint: "…kept",
    });
  });
});

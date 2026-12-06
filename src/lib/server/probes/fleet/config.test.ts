import { describe, it, expect, beforeEach, vi } from "vitest";

const fake = { getProbeFleetConfig: vi.fn<() => Promise<unknown>>() };

vi.mock("../../db/db.js", () => ({ default: { getProbeFleetConfig: () => fake.getProbeFleetConfig() } }));
vi.mock("../../db/orgContext.js", () => ({ runWithOrg: (_org: number, fn: () => unknown) => fn() }));

const { loadFleetCredentials, sealFleetSecret, clearFleetConfigCache } = await import("./config.js");

const SECRET = "a-long-shared-signing-key";

function row() {
  return { url: "https://fleet.example", ...sealFleetSecret(SECRET) };
}

beforeEach(() => {
  clearFleetConfigCache();
  fake.getProbeFleetConfig.mockReset();
});

describe("sealFleetSecret", () => {
  it("stores nothing readable and a hint of the last four characters", () => {
    const sealed = sealFleetSecret(SECRET);
    expect(sealed.secret_encrypted).not.toContain(SECRET);
    expect(sealed.secret_hint).toBe("…" + SECRET.slice(-4));
  });
});

describe("loadFleetCredentials", () => {
  it("opens the stored key", async () => {
    fake.getProbeFleetConfig.mockResolvedValue(row());
    expect(await loadFleetCredentials(1)).toEqual({ url: "https://fleet.example", secret: SECRET });
  });

  it("is null when nothing is configured", async () => {
    fake.getProbeFleetConfig.mockResolvedValue(undefined);
    expect(await loadFleetCredentials(1)).toBeNull();
  });

  it("is null when the key cannot be opened, so fleet regions fall back to local", async () => {
    fake.getProbeFleetConfig.mockResolvedValue({ url: "https://fleet.example", secret_encrypted: "not-sealed" });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await loadFleetCredentials(1)).toBeNull();
    error.mockRestore();
  });

  it("reuses a read for a short while, and again after the cache is cleared", async () => {
    fake.getProbeFleetConfig.mockResolvedValue(row());
    await loadFleetCredentials(1);
    await loadFleetCredentials(1);
    expect(fake.getProbeFleetConfig).toHaveBeenCalledTimes(1);

    clearFleetConfigCache();
    await loadFleetCredentials(1);
    expect(fake.getProbeFleetConfig).toHaveBeenCalledTimes(2);
  });

  it("does not remember a failed read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    fake.getProbeFleetConfig.mockRejectedValueOnce(new Error("db down"));
    expect(await loadFleetCredentials(1)).toBeNull();

    fake.getProbeFleetConfig.mockResolvedValue(row());
    expect(await loadFleetCredentials(1)).toMatchObject({ secret: SECRET });
    error.mockRestore();
  });

  it("keeps each org's Worker apart", async () => {
    fake.getProbeFleetConfig.mockResolvedValueOnce(row()).mockResolvedValueOnce(undefined);
    expect(await loadFleetCredentials(1)).not.toBeNull();
    expect(await loadFleetCredentials(2)).toBeNull();
  });
});

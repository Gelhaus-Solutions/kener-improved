import { describe, it, expect, beforeEach, vi } from "vitest";

const fake = {
  getFold: vi.fn<(tag: string) => Promise<unknown>>(),
  removeFold: vi.fn<(tag: string) => Promise<number>>(),
  revertFold: vi.fn<(tag: string) => Promise<unknown>>(),
};

vi.mock("$lib/server/db/db.js", () => ({
  default: { getFold: (tag: string) => fake.getFold(tag), removeFold: (tag: string) => fake.removeFold(tag) },
}));
vi.mock("$lib/server/regions/foldApply.js", () => ({ revertFold: (tag: string) => fake.revertFold(tag) }));

const action = (await import("./unfoldMultiRegionMonitor.js")).default;
const run = (payload: Record<string, unknown>) => action.handler(payload as never, {} as never);
const NOW = () => Math.floor(Date.now() / 1000);

beforeEach(() => {
  for (const fn of Object.values(fake)) fn.mockReset();
  fake.revertFold.mockResolvedValue({ restored_members: ["a"], dropped_members: [], deactivated_endpoints: [] });
});

it("restores a service whose fold is still kept", async () => {
  fake.getFold.mockResolvedValue({ expires_at: NOW() + 1000 });
  expect(await run({ monitor_tag: "shop" })).toMatchObject({ success: true, restored_members: ["a"] });
  expect(fake.revertFold).toHaveBeenCalledWith("shop");
});

it("refuses a service that was never folded", async () => {
  fake.getFold.mockResolvedValue(undefined);
  await expect(run({ monitor_tag: "shop" })).rejects.toThrow(/no stored fold/i);
  expect(fake.revertFold).not.toHaveBeenCalled();
});

it("refuses, and drops the copy, once the 30 days have passed", async () => {
  fake.getFold.mockResolvedValue({ expires_at: NOW() - 1 });
  await expect(run({ monitor_tag: "shop" })).rejects.toThrow(/expired/);
  expect(fake.removeFold).toHaveBeenCalledWith("shop");
  expect(fake.revertFold).not.toHaveBeenCalled();
});

it("needs a monitor", async () => {
  await expect(run({})).rejects.toThrow(/required/);
});

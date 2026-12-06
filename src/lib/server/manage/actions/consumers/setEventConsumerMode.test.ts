import { describe, expect, it, vi } from "vitest";

const InsertKeyValue = vi.fn();

vi.mock("$lib/server/db/db.js", () => ({ default: {} }));
vi.mock("$lib/server/controllers/controller.js", () => ({
  InsertKeyValue: (...args: unknown[]) => InsertKeyValue(...args),
}));
vi.mock("$lib/server/controllers/siteDataController.js", () => ({ GetSiteDataByKey: async () => ({}) }));

const { default: setEventConsumerMode } = await import("./setEventConsumerMode.js");

describe("setEventConsumerMode", () => {
  it.each(["subscribers", "triggers"])("refuses to change %s, the only sender of its notifications", async (name) => {
    for (const mode of ["off", "legacy", "shadow", "live"] as const) {
      await expect(setEventConsumerMode.handler({ name, mode })).rejects.toThrow(/only sender/);
    }
    expect(InsertKeyValue).not.toHaveBeenCalled();
  });

  it("still changes a consumer that is not locked", async () => {
    await expect(setEventConsumerMode.handler({ name: "webhook", mode: "off" })).resolves.toMatchObject({
      success: true,
      mode: "off",
    });
    expect(InsertKeyValue).toHaveBeenCalledOnce();
  });
});

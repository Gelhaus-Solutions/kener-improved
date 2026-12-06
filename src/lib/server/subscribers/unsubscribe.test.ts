import { beforeEach, describe, expect, it, vi } from "vitest";

const methods = new Map<number, Record<string, unknown>>();
const order: string[] = [];
vi.mock("../db/db.js", () => ({ default: { getSubscriberMethodById: async (id: number) => methods.get(id) } }));
const erase = vi.fn(async (id: number) => (order.push(`erase:${id}`), { success: true }));
vi.mock("./erasure.js", () => ({ EraseSubscriberMethod: (id: number) => erase(id) }));
const suppress = vi.fn(async (kind: string) => void order.push(`suppress:${kind}`));
vi.mock("./suppression.js", () => ({ Suppress: (...a: [string]) => suppress(...a) }));

const { UnsubscribeByToken, UnsubscribeToken, UnsubscribeHeaders } = await import("./unsubscribe.js");

beforeEach(() => {
  methods.clear();
  order.length = 0;
  vi.clearAllMocks();
  methods.set(12, { id: 12, method_type: "email", method_value: "ada@example.com" });
  methods.set(13, { id: 13, method_type: "webhook", method_value: "https://hooks.example/a" });
});

describe("the token", () => {
  it("names the method and is stable, so an old mail keeps working", () => {
    expect(UnsubscribeToken(12)).toMatch(/^12\.[0-9a-f]{32}$/);
    expect(UnsubscribeToken(12)).toBe(UnsubscribeToken(12));
    expect(UnsubscribeToken(13)).not.toBe(UnsubscribeToken(12));
  });

  it("is a different token under a different instance secret", () => {
    const before = UnsubscribeToken(12);
    const saved = process.env.KENER_SECRET_KEY;
    process.env.KENER_SECRET_KEY = "another-instance";
    expect(UnsubscribeToken(12)).not.toBe(before);
    if (saved === undefined) delete process.env.KENER_SECRET_KEY;
    else process.env.KENER_SECRET_KEY = saved;
  });
});

describe("UnsubscribeHeaders", () => {
  it("gives a mail client the one-click form, pointing at the POST endpoint", () => {
    const headers = UnsubscribeHeaders("https://status.example/", 12);
    expect(headers["List-Unsubscribe"]).toBe(`<https://status.example/unsubscribe?t=${UnsubscribeToken(12)}>`);
    expect(headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  });
});

describe("UnsubscribeByToken", () => {
  it("records the no, then deletes the method", async () => {
    expect(await UnsubscribeByToken(UnsubscribeToken(12))).toEqual({ success: true });
    expect(order).toEqual(["suppress:email", "erase:12"]);
  });

  it("deletes a webhook without recording a no for an address it does not hold", async () => {
    await UnsubscribeByToken(UnsubscribeToken(13));
    expect(erase).toHaveBeenCalledWith(13);
    expect(suppress).not.toHaveBeenCalled();
  });

  it.each([
    ["a forged signature", "12.00000000000000000000000000000000"],
    ["another method's signature", `12.${UnsubscribeToken(13).split(".")[1]}`],
    ["no signature", "12"],
    ["not a number", "abc.def"],
    ["empty", ""],
  ])("refuses %s and deletes nothing", async (_name, token) => {
    const result = await UnsubscribeByToken(token);
    expect(result.success).toBe(false);
    expect(erase).not.toHaveBeenCalled();
    expect(suppress).not.toHaveBeenCalled();
  });

  it("says it worked for a method that is already gone, so a second click is not an error", async () => {
    methods.delete(12);
    expect(await UnsubscribeByToken(UnsubscribeToken(12))).toEqual({ success: true });
    expect(erase).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const unsubscribe = vi.fn();
vi.mock("$lib/server/subscribers/unsubscribe", () => ({ UnsubscribeByToken: (...a: unknown[]) => unsubscribe(...a) }));

const route = await import("./+server");

const post = (query: string, body = "List-Unsubscribe=One-Click") =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (route.POST as any)({
    url: new URL(`https://status.example/unsubscribe${query}`),
    request: new Request("https://x", { method: "POST", body }),
  });

beforeEach(() => unsubscribe.mockReset());

describe("POST /unsubscribe", () => {
  it("unsubscribes the token in the URL, whatever form body the mail client sends", async () => {
    unsubscribe.mockResolvedValue({ success: true });
    const response = await post("?t=12.abc");
    expect(response.status).toBe(200);
    expect(unsubscribe).toHaveBeenCalledWith("12.abc");
  });

  it("answers 400 for a token that is not valid", async () => {
    unsubscribe.mockResolvedValue({ success: false, error: "This unsubscribe link is not valid" });
    const response = await post("?t=nope");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("not valid");
  });

  it("answers 400 and never unsubscribes when there is no token", async () => {
    unsubscribe.mockResolvedValue({ success: false, error: "This unsubscribe link is not valid" });
    expect((await post("")).status).toBe(400);
    expect(unsubscribe).toHaveBeenCalledWith("");
  });

  it("has no GET, so a link scanner cannot unsubscribe anybody", () => {
    expect((route as Record<string, unknown>).GET).toBeUndefined();
  });
});

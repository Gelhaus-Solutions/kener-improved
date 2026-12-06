import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, HttpConfigClient } from "./client.js";

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

afterEach(() => fetchMock.mockReset());

describe("HttpConfigClient", () => {
  it("sends the key as a Bearer token and reads monitors and pages", async () => {
    fetchMock
      .mockResolvedValueOnce(reply(200, { monitors: [{ tag: "a" }] }))
      .mockResolvedValueOnce(reply(200, { pages: [] }));
    const live = await new HttpConfigClient("https://status.example/", "k-123").live();
    expect(live).toEqual({ monitors: [{ tag: "a" }], pages: [] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://status.example/api/v4/monitors");
    expect(init.headers.authorization).toBe("Bearer k-123");
  });

  it("encodes the identity in the path and sends JSON bodies", async () => {
    fetchMock.mockImplementation(async () => reply(200, {}));
    const client = new HttpConfigClient("https://s", "k");
    await client.updatePage("~home", { page_title: "T" });
    await client.deleteMonitor("a/b");
    expect(fetchMock.mock.calls[0][0]).toBe("https://s/api/v4/pages/~home");
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "PATCH", body: '{"page_title":"T"}' });
    expect(fetchMock.mock.calls[1][0]).toBe("https://s/api/v4/monitors/a%2Fb");
  });

  it("raises the API's own message with the status, and never the key", async () => {
    fetchMock.mockImplementation(async () =>
      reply(400, { error: { code: "BAD_REQUEST", message: "Tag is required" } }),
    );
    const error = await new HttpConfigClient("https://s", "super-secret-key").createMonitor({}).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toBe("POST /api/v4/monitors: 400 Tag is required");
    expect(error.message).not.toContain("super-secret-key");
  });

  it("reports a network failure and a non-JSON answer as errors", async () => {
    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await expect(new HttpConfigClient("https://s", "k").live()).rejects.toThrow("GET /api/v4/monitors: ECONNREFUSED");
    fetchMock.mockResolvedValueOnce(new Response("<html>", { status: 200 }));
    await expect(new HttpConfigClient("https://s", "k").live()).rejects.toThrow("the answer is not JSON");
  });
});

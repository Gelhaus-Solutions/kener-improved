import { describe, expect, it, vi } from "vitest";

// KENER-63: a client-side navigation into a closed page gets the load's 401,
// which SvelteKit sends inside a 200 data response, so the error page can show
// the sign-in card. Nothing else in a data response gets past the gate.

vi.mock("$lib/server/access/readerAccess", () => ({
  RunAsReader: (_sources: unknown, fn: () => Promise<unknown>) => fn(),
  CurrentReaderAccess: async () => ({
    gated: true,
    gatedPagesByPath: new Map([
      [
        "secret",
        { page: { id: 3, page_path: "secret", page_title: "Secret" }, decision: { open: false, via: "password" } },
      ],
    ]),
    closedPageIds: new Set([3]),
    restrictedTags: new Set(["priv"]),
    viewer: null,
  }),
}));
vi.mock("$lib/server/controllers/userController", () => ({
  CanSeeHiddenMonitors: async () => false,
  GetLoggedInSession: async () => null,
}));
vi.mock("$lib/server/controllers/publicMonitorResolver", () => ({
  ResolvePublicMonitor: async (name: string) => ({ tag: name }),
}));

import { readerAccessHandle } from "./readerAccess";

const gateNode = {
  type: "error",
  error: { message: "Sign in to view this page", gate: { via: "password", pagePath: "secret", pageTitle: "Secret" } },
  status: 401,
};
const layoutNode = { type: "data", data: [{ siteName: 1 }, "Status"], uses: {} };

function json(body: unknown, contentType = "application/json"): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": contentType } });
}

async function request(
  routeId: string,
  params: Record<string, string>,
  isDataRequest: boolean,
  answer: () => Response,
): Promise<Response> {
  return readerAccessHandle({
    event: {
      route: { id: routeId },
      params,
      locals: {},
      cookies: { get: () => undefined, getAll: () => [] },
      getClientAddress: () => "203.0.113.5",
      url: new URL("https://status.example.com/secret/history/__data.json"),
      isDataRequest,
    } as never,
    resolve: async () => answer(),
  });
}

describe("a data request into a closed page", () => {
  it("passes the load's 401 through, so the client shows the sign-in card", async () => {
    const response = await request("/(kener)/[page_path]/history", { page_path: "secret" }, true, () =>
      json({ type: "data", nodes: [layoutNode, gateNode] }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect((await response.json()).nodes[1]).toEqual(gateNode);
  });

  it("does the same for a monitor only on closed pages", async () => {
    const response = await request("/(kener)/monitors/[monitor_tag]", { monitor_tag: "priv" }, true, () =>
      json({ type: "data", nodes: [layoutNode, gateNode] }),
    );
    expect(response.status).toBe(200);
  });

  it("answers a bare 401 when the page's node carries data", async () => {
    const response = await request("/(kener)/[page_path]/history", { page_path: "secret" }, true, () =>
      json({ type: "data", nodes: [layoutNode, { type: "data", data: ["private incidents"], uses: {} }] }),
    );
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("Unauthorized");
  });

  it("answers a bare 401 for another error, a stream or a redirect", async () => {
    for (const answer of [
      () => json({ type: "data", nodes: [layoutNode, { ...gateNode, status: 500 }] }),
      () => json({ type: "data", nodes: [layoutNode, gateNode] }, "text/sveltekit-data"),
      () => json({ type: "redirect", location: "/elsewhere" }),
    ]) {
      expect((await request("/(kener)/[page_path]", { page_path: "secret" }, true, answer)).status).toBe(401);
    }
  });

  it("never lets the 401 node through a page request that is not a data request", async () => {
    const response = await request("/(kener)/[page_path]", { page_path: "secret" }, false, () =>
      json({ type: "data", nodes: [layoutNode, gateNode] }),
    );
    expect(response.status).toBe(401);
  });
});

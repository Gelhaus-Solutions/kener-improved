import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The redirect URI the two OIDC routes use. `url.origin` is `ORIGIN` for every
// request under adapter-node, so these requests carry the main hostname in the
// URL and the visitor's in the Host header, as production does.

const MAIN = "https://status.example.org";

vi.mock("$lib/server/db/db", () => ({
  default: {
    getActiveOrgDomains: vi.fn(async () => [{ org_id: 2, hostname: "status.acme.example" }]),
    getActivePageDomains: vi.fn(async () => [{ org_id: 2, hostname: "api-status.acme.example" }]),
  },
}));

const build = vi.fn(async (_settings: unknown, _callbackUrl: string) => ({
  url: "https://id.example/authorize",
  state: "s",
  nonce: "n",
  codeVerifier: "v",
}));
const handle = vi.fn(async (_settings: unknown, _currentUrl: URL) => {
  throw new Error("stop after the token exchange");
});

vi.mock("$lib/server/controllers/oidcController", () => ({
  GetOidcSettings: vi.fn(async () => ({ enabled: true })),
  BuildAuthorizationUrl: build,
  HandleCallback: handle,
  FindOrCreateOidcUser: vi.fn(),
  GenerateOidcSession: vi.fn(),
  OidcLoginError: class extends Error {},
}));
vi.mock("$lib/server/audit/events", () => ({ auditOidcCallback: vi.fn() }));

const login = (await import("./login/+server")).GET;
const callback = (await import("./callback/+server")).GET;
const { runWithOrg } = await import("$lib/server/db/orgContext");

function event(path: string, host: string) {
  return {
    url: new URL(path, MAIN),
    request: new Request(new URL(path, MAIN), { headers: { host } }),
    cookies: { get: () => "x", set: () => {}, delete: () => {} },
    getClientAddress: () => "127.0.0.1",
  } as never;
}

/** Runs a route that ends in a thrown redirect, in the org `orgResolve` would have set. */
async function visit(
  route: typeof login | typeof callback,
  orgId: number,
  host: string,
  path: string,
  orgPrefix = "",
): Promise<void> {
  await runWithOrg(
    orgId,
    async () => {
      await expect(route(event(path, host))).rejects.toMatchObject({ status: 302 });
    },
    orgPrefix,
  );
}

const sent = () => build.mock.calls[0][1];
const exchanged = () => handle.mock.calls[0][1].href;

describe("OIDC redirect URI", () => {
  beforeEach(() => {
    build.mockClear();
    handle.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.unstubAllEnvs());

  it("returns the browser to the org's own hostname", async () => {
    await visit(login, 2, "status.acme.example", "/account/oidc/login");
    expect(sent()).toBe("https://status.acme.example/account/oidc/callback");
  });

  it("returns the browser to a page's hostname", async () => {
    await visit(login, 2, "api-status.acme.example:443", "/account/oidc/login");
    expect(sent()).toBe("https://api-status.acme.example/account/oidc/callback");
  });

  it("exchanges the code under the same URI it asked for", async () => {
    await visit(callback, 2, "status.acme.example", "/account/oidc/callback?code=c&state=x");
    expect(exchanged()).toBe("https://status.acme.example/account/oidc/callback?code=c&state=x");
  });

  it("keeps the /o/<slug> prefix for an org reached through it", async () => {
    await visit(login, 3, "status.example.org", "/o/beta/account/oidc/login", "/o/beta");
    expect(sent()).toBe(`${MAIN}/o/beta/account/oidc/callback`);

    await visit(callback, 3, "status.example.org", "/o/beta/account/oidc/callback?code=c", "/o/beta");
    expect(exchanged()).toBe(`${MAIN}/o/beta/account/oidc/callback?code=c`);
  });

  it("keeps ORIGIN for the default org whatever the Host header says", async () => {
    await visit(login, 1, "kener:3000", "/account/oidc/login");
    expect(sent()).toBe(`${MAIN}/account/oidc/callback`);
  });

  it("keeps /o/<slug> when the Host header is one nobody bound", async () => {
    await visit(login, 3, "evil.example", "/o/beta/account/oidc/login", "/o/beta");
    expect(sent()).toBe(`${MAIN}/o/beta/account/oidc/callback`);
  });

  it("never uses another org's hostname", async () => {
    await visit(login, 3, "status.acme.example", "/o/beta/account/oidc/login", "/o/beta");
    expect(sent()).toBe(`${MAIN}/o/beta/account/oidc/callback`);
  });

  it("exchanges the code under ORIGIN when the Host header is forged", async () => {
    await visit(callback, 1, "evil.example", "/account/oidc/callback?code=c&state=x");
    expect(exchanged()).toBe(`${MAIN}/account/oidc/callback?code=c&state=x`);
  });

  it("includes the base path", async () => {
    vi.stubEnv("KENER_BASE_PATH", "/status");
    await visit(login, 2, "status.acme.example", "/status/account/oidc/login");
    expect(sent()).toBe("https://status.acme.example/status/account/oidc/callback");
  });
});

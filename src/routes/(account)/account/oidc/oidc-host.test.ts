import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";

// Org 1 is the instance's own (ORIGIN, status.gplatform.org), org 2 is Postiz on
// status.postiz.com, org 3 another tenant. Only org 2 has OIDC on.
const calls = vi.hoisted(() => ({
  settingsOrg: [] as (number | undefined)[],
  callbackUrl: [] as string[],
  currentUrl: [] as string[],
}));

vi.mock("$lib/server/db/db", () => ({
  default: {
    getActiveOrgDomains: vi.fn(async () => [
      { hostname: "status.postiz.com", org_id: 2 },
      { hostname: "status.acme.com", org_id: 3 },
    ]),
    getActivePageDomains: vi.fn(async () => []),
    getOrgBySlug: vi.fn(async () => null),
  },
}));
vi.mock("$lib/server/controllers/apiController", () => ({ AuthenticateAPIKey: vi.fn(async () => null) }));
vi.mock("$lib/server/audit/events", () => ({ auditOidcCallback: vi.fn() }));
vi.mock("$lib/server/controllers/oidcController", async () => {
  const { getOrgContext } = await import("$lib/server/db/orgContext");
  class OidcLoginError extends Error {
    constructor(public code: string) {
      super(code);
    }
  }
  return {
    OidcLoginError,
    GetOidcSettings: vi.fn(async () => {
      const orgId = getOrgContext()?.orgId;
      calls.settingsOrg.push(orgId);
      return orgId === 2 ? { enabled: true, issuer_url: "https://auth.postiz.com/application/o/kener/" } : null;
    }),
    BuildAuthorizationUrl: vi.fn(async (_settings: unknown, callbackUrl: string) => {
      calls.callbackUrl.push(callbackUrl);
      const url = new URL("https://auth.postiz.com/application/o/authorize/");
      url.searchParams.set("redirect_uri", callbackUrl);
      return { url: url.href, state: "st", nonce: "no", codeVerifier: "cv" };
    }),
    HandleCallback: vi.fn(async (_s: unknown, currentUrl: URL) => {
      calls.currentUrl.push(currentUrl.href);
      return {
        issuer: "https://auth.postiz.com",
        sub: "u1",
        email: "a@postiz.com",
        name: "A",
        groups: [],
        mfaAsserted: false,
      };
    }),
    FindOrCreateOidcUser: vi.fn(async () => ({ id: 7, email: "a@postiz.com", is_active: 1, role_ids: [1] })),
    GenerateOidcSession: vi.fn(async () => ({
      token: "tok",
      cookieConfig: { name: "kener-user", path: "/", maxAge: 60, httpOnly: true, secure: true, sameSite: "lax" },
    })),
  };
});

const { orgResolveHandle, invalidateOrgDomainCache } = await import("$lib/server/http/orgResolve");
const { GET: login } = await import("./login/+server");
const { GET: callback } = await import("./callback/+server");

type Jar = Map<string, { value: string; opts: Record<string, unknown> }>;

function cookieJar(jar: Jar) {
  return {
    get: (name: string) => jar.get(name)?.value,
    set: (name: string, value: string, opts: Record<string, unknown>) => jar.set(name, { value, opts }),
    delete: (name: string) => jar.delete(name),
  };
}

/**
 * A request as adapter-node hands it over: `url` pinned to ORIGIN, the real host
 * only in the Host header. Runs through the real org resolution first.
 */
async function send(
  handler: (event: RequestEvent) => Promise<Response>,
  host: string,
  pathAndQuery: string,
  jar: Jar,
): Promise<{ status: number; location?: string }> {
  const event = {
    url: new URL(pathAndQuery, "https://status.gplatform.org"),
    request: new Request(`https://status.gplatform.org${pathAndQuery}`, { headers: { host } }),
    cookies: cookieJar(jar),
    locals: {},
    params: {},
    getClientAddress: () => "203.0.113.9",
  } as unknown as RequestEvent;
  try {
    await orgResolveHandle({ event, resolve: (e) => handler(e as RequestEvent) });
    return { status: 200 };
  } catch (e) {
    const thrown = e as { status: number; location?: string };
    return { status: thrown.status, location: thrown.location };
  }
}

describe("OIDC sign-in on an org's own host", () => {
  const savedOrigin = process.env.ORIGIN;

  beforeEach(() => {
    process.env.ORIGIN = "https://status.gplatform.org";
    invalidateOrgDomainCache();
    calls.settingsOrg.length = 0;
    calls.callbackUrl.length = 0;
    calls.currentUrl.length = 0;
  });

  afterEach(() => {
    if (savedOrigin === undefined) delete process.env.ORIGIN;
    else process.env.ORIGIN = savedOrigin;
  });

  it("builds the callback from the host the login came in on, not from ORIGIN", async () => {
    const res = await send(login, "status.postiz.com", "/account/oidc/login", new Map());

    expect(res.status).toBe(302);
    expect(calls.callbackUrl).toEqual(["https://status.postiz.com/account/oidc/callback"]);
    expect(new URL(res.location!).searchParams.get("redirect_uri")).toBe(
      "https://status.postiz.com/account/oidc/callback",
    );
  });

  it("sets the state cookies host-only, so they come back to that same host", async () => {
    const jar: Jar = new Map();
    await send(login, "status.postiz.com", "/account/oidc/login", jar);

    for (const name of ["oidc-state", "oidc-nonce", "oidc-code-verifier"]) {
      expect(jar.get(name)?.opts).not.toHaveProperty("domain");
    }
    // The browser returns to the callback's host, which is the one holding them.
    expect(new URL(calls.callbackUrl[0]).host).toBe("status.postiz.com");
  });

  it("resolves the org by host on the callback and redeems the code there", async () => {
    const jar: Jar = new Map();
    await send(login, "status.postiz.com", "/account/oidc/login", jar);
    const res = await send(callback, "status.postiz.com", "/account/oidc/callback?code=c1&state=st", jar);

    expect(calls.settingsOrg).toEqual([2, 2]);
    expect(calls.currentUrl).toEqual(["https://status.postiz.com/account/oidc/callback?code=c1&state=st"]);
    expect(res.status).toBe(302);
    expect(res.location).toBe("/manage/app/site-configurations");
    expect(jar.get("kener-user")?.value).toBe("tok");
    expect(jar.has("oidc-state")).toBe(false);
  });

  it("refuses a login whose host is not one of the org's", async () => {
    // A request naming Postiz by its domain but carrying a host the org does
    // not own cannot reach Postiz's settings at all; one that does reach them
    // with a foreign host is refused rather than given a callback there.
    const { runWithOrg } = await import("$lib/server/db/orgContext");
    const event = {
      url: new URL("https://status.gplatform.org/account/oidc/login"),
      request: new Request("https://status.gplatform.org/account/oidc/login", { headers: { host: "status.acme.com" } }),
      cookies: cookieJar(new Map()),
    } as unknown as RequestEvent;

    await expect(runWithOrg(2, () => login(event as Parameters<typeof login>[0]))).rejects.toMatchObject({
      status: 400,
    });
    expect(calls.callbackUrl).toEqual([]);
  });

  it("refuses a callback whose host is not one of the org's", async () => {
    const { runWithOrg } = await import("$lib/server/db/orgContext");
    const jar: Jar = new Map([
      ["oidc-state", { value: "st", opts: {} }],
      ["oidc-nonce", { value: "no", opts: {} }],
      ["oidc-code-verifier", { value: "cv", opts: {} }],
    ]);
    const event = {
      url: new URL("https://status.gplatform.org/account/oidc/callback?code=c1&state=st"),
      request: new Request("https://status.gplatform.org/account/oidc/callback?code=c1&state=st", {
        headers: { host: "evil.example" },
      }),
      cookies: cookieJar(jar),
      getClientAddress: () => "203.0.113.9",
    } as unknown as RequestEvent;

    await expect(runWithOrg(2, () => callback(event as Parameters<typeof callback>[0]))).rejects.toMatchObject({
      status: 400,
    });
    expect(calls.currentUrl).toEqual([]);
  });

  it("does not offer the org's sign-in on the instance's main host", async () => {
    const res = await send(login, "status.gplatform.org", "/account/oidc/login", new Map());
    expect(res.status).toBe(404);
    expect(calls.settingsOrg).toEqual([1]);
  });
});

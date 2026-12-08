import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTION_PERMISSION_MAP } from "$lib/allPerms";

// What the settings screen shows follows the org being managed, not the hostname
// the operator reached the screen on.

const orgDomains: Array<{ org_id: number; hostname: string }> = [];
const pageDomains: Array<{ org_id: number; hostname: string }> = [];

vi.mock("$lib/server/db/db", () => ({
  default: {
    getActiveOrgDomains: vi.fn(async () => orgDomains),
    getActivePageDomains: vi.fn(async () => pageDomains),
    getOrgById: vi.fn(async (id: number) => ({ id, slug: "beta" })),
  },
}));

const action = (await import("./getOidcCallbackUrls.js")).default;

const urls = (orgId: number) => action.handler({} as never, { orgId } as never);

describe("getOidcCallbackUrls", () => {
  beforeEach(() => {
    orgDomains.length = 0;
    pageDomains.length = 0;
    vi.stubEnv("ORIGIN", "https://status.example.org");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("needs the same permission as reading the settings", () => {
    expect(ACTION_PERMISSION_MAP.getOidcCallbackUrls).toBe(ACTION_PERMISSION_MAP.getOidcSettingsMasked);
  });

  it("lists every hostname of the managed org, then its /o/<slug> URL", async () => {
    orgDomains.push({ org_id: 2, hostname: "status.acme.example" }, { org_id: 3, hostname: "status.other.example" });
    pageDomains.push({ org_id: 2, hostname: "API.acme.example" });
    expect(await urls(2)).toEqual([
      "https://status.acme.example/account/oidc/callback",
      "https://api.acme.example/account/oidc/callback",
      "https://status.example.org/o/beta/account/oidc/callback",
    ]);
  });

  it("puts ORIGIN first for the default org", async () => {
    orgDomains.push({ org_id: 1, hostname: "status.example.net" });
    expect(await urls(1)).toEqual([
      "https://status.example.org/account/oidc/callback",
      "https://status.example.net/account/oidc/callback",
    ]);
  });

  it("leaves ORIGIN out when another org claims that hostname", async () => {
    orgDomains.push({ org_id: 2, hostname: "status.example.org" });
    expect(await urls(1)).toEqual([]);
  });

  it("gives an org without a hostname its /o/<slug> URL", async () => {
    expect(await urls(2)).toEqual(["https://status.example.org/o/beta/account/oidc/callback"]);
  });

  it("has no /o/<slug> URL when ORIGIN's hostname is the org's own", async () => {
    orgDomains.push({ org_id: 2, hostname: "status.example.org" });
    expect(await urls(2)).toEqual(["https://status.example.org/account/oidc/callback"]);
  });

  it("has no /o/<slug> URL when another org claims ORIGIN's hostname", async () => {
    orgDomains.push({ org_id: 3, hostname: "status.example.org" });
    expect(await urls(2)).toEqual([]);
  });

  it("answers null without ORIGIN, so the screen can say so", async () => {
    vi.stubEnv("ORIGIN", "");
    expect(await urls(2)).toBeNull();
  });

  it("gives a hostname in both tables to the page's org, as routing does", async () => {
    orgDomains.push({ org_id: 2, hostname: "status.acme.example" });
    pageDomains.push({ org_id: 3, hostname: "status.acme.example" });
    expect(await urls(3)).toEqual([
      "https://status.acme.example/account/oidc/callback",
      "https://status.example.org/o/beta/account/oidc/callback",
    ]);
    expect(await urls(2)).toEqual(["https://status.example.org/o/beta/account/oidc/callback"]);
  });
});

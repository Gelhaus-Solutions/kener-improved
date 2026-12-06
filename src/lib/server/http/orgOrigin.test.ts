import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// status.postiz.com belongs to org 2, status.acme.com to org 3.
vi.mock("../db/db.js", () => ({
  default: {
    getActiveOrgDomains: vi.fn(async () => [
      { hostname: "status.postiz.com", org_id: 2 },
      { hostname: "status.acme.com", org_id: 3 },
    ]),
    getActivePageDomains: vi.fn(async () => [{ hostname: "page.postiz.com", org_id: 2, page_id: 5, page_path: "/" }]),
  },
}));
vi.mock("../controllers/apiController.js", () => ({ AuthenticateAPIKey: vi.fn(async () => null) }));

const { orgRequestOrigin } = await import("./orgOrigin.js");
const { invalidateOrgDomainCache } = await import("./orgResolve.js");
const { runWithOrg } = await import("../db/orgContext.js");

// adapter-node pins event.url to ORIGIN whatever host the request came in on.
const pinned = new URL("https://status.gplatform.org/account/oidc/login");

const originFor = (orgId: number, host: string | null, forwardedProto: string | null = null) =>
  runWithOrg(orgId, () => orgRequestOrigin({ host, forwardedProto, url: pinned }));

describe("orgRequestOrigin", () => {
  const savedOrigin = process.env.ORIGIN;

  beforeEach(() => {
    process.env.ORIGIN = "https://status.gplatform.org";
    invalidateOrgDomainCache();
  });

  afterEach(() => {
    if (savedOrigin === undefined) delete process.env.ORIGIN;
    else process.env.ORIGIN = savedOrigin;
  });

  it("uses the host the request came in on when it is one of the org's domains", async () => {
    expect(await originFor(2, "status.postiz.com")).toBe("https://status.postiz.com");
  });

  it("accepts the org's page domains too", async () => {
    expect(await originFor(2, "page.postiz.com")).toBe("https://page.postiz.com");
  });

  it("refuses a domain of another org", async () => {
    expect(await originFor(2, "status.acme.com")).toBeNull();
  });

  it("refuses a host no org has", async () => {
    expect(await originFor(2, "evil.example")).toBeNull();
  });

  it("refuses a missing or unusable host", async () => {
    expect(await originFor(2, null)).toBeNull();
    expect(await originFor(2, "*")).toBeNull();
    expect(await originFor(2, "evil.example/@status.postiz.com")).toBeNull();
  });

  it("accepts the instance's own host for any org", async () => {
    expect(await originFor(1, "status.gplatform.org")).toBe("https://status.gplatform.org");
    expect(await originFor(2, "status.gplatform.org")).toBe("https://status.gplatform.org");
  });

  it("matches case and port insensitively, keeping the port in the result", async () => {
    expect(await originFor(2, "Status.Postiz.com:8443")).toBe("https://Status.Postiz.com:8443");
  });

  it("takes the scheme from the proxy, else from ORIGIN", async () => {
    expect(await originFor(2, "status.postiz.com", "http")).toBe("http://status.postiz.com");
    process.env.ORIGIN = "http://status.gplatform.org";
    expect(await originFor(2, "status.postiz.com")).toBe("http://status.postiz.com");
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { adminAllowlistHandle, IsAdminRoute, ParseAllowlist } from "./adminAllowlist";

describe("ParseAllowlist", () => {
  const list = ParseAllowlist("192.168.178.0/24, 10.0.0.5 2001:db8:42::/48\n::1");

  it.each([
    ["192.168.178.20", true],
    ["192.168.179.20", false],
    ["10.0.0.5", true],
    ["10.0.0.6", false],
    ["2001:db8:42:1::7", true],
    ["2001:db8:43::7", false],
    ["::1", true],
    ["::ffff:192.168.178.20", true],
    ["::ffff:192.168.179.20", false],
    ["not-an-address", false],
    [null, false],
  ])("%s is allowed: %s", (address, allowed) => {
    expect(list.allows(address)).toBe(allowed);
  });

  it("names the entries that are not an address or a range, and lets them allow nothing", () => {
    const parsed = ParseAllowlist("10.0.0.0/8 example.com 10.1.0.0/33 fe80::/129 1.2.3.4/8/1 2001:db8::/32");
    expect(parsed.invalid).toEqual(["example.com", "10.1.0.0/33", "fe80::/129", "1.2.3.4/8/1"]);
    expect(parsed.allows("10.9.9.9")).toBe(true);
    expect(parsed.allows("2001:db8::1")).toBe(true);
    expect(parsed.allows("1.2.3.4")).toBe(false);
  });
});

describe("IsAdminRoute", () => {
  it.each([
    ["/(manage)/manage/app/monitors", true],
    ["/(manage)/manage/api", true],
    ["/(account)/account/signin", true],
    ["/(kener)/[page_path]", false],
    ["/(api)/api/v4/monitors", false],
    [null, false],
  ])("%s: %s", (routeId, admin) => {
    expect(IsAdminRoute(routeId)).toBe(admin);
  });
});

describe("adminAllowlistHandle", () => {
  afterEach(() => {
    delete process.env.KENER_ADMIN_ALLOWLIST;
  });

  async function request(routeId: string | null, address: string | (() => string)) {
    const resolve = vi.fn(async () => new Response("ok"));
    const event = {
      route: { id: routeId },
      getClientAddress: typeof address === "function" ? address : () => address,
    };
    const response = await adminAllowlistHandle({ event, resolve } as never);
    return { status: response.status, resolved: resolve.mock.calls.length === 1 };
  }

  it("lets everyone through while the variable is unset", async () => {
    expect(await request("/(manage)/manage/app/monitors", "203.0.113.9")).toEqual({ status: 200, resolved: true });
  });

  it("refuses an admin route to an address outside the list, and serves one inside it", async () => {
    process.env.KENER_ADMIN_ALLOWLIST = "192.168.178.0/24";
    expect(await request("/(manage)/manage/app/monitors", "203.0.113.9")).toEqual({ status: 403, resolved: false });
    expect(await request("/(account)/account/signin", "203.0.113.9")).toEqual({ status: 403, resolved: false });
    expect(await request("/(manage)/manage/app/monitors", "192.168.178.7")).toEqual({ status: 200, resolved: true });
  });

  it("leaves the status page and the API alone", async () => {
    process.env.KENER_ADMIN_ALLOWLIST = "192.168.178.0/24";
    expect(await request("/(kener)/[page_path]", "203.0.113.9")).toEqual({ status: 200, resolved: true });
    expect(await request("/(api)/api/v4/monitors", "203.0.113.9")).toEqual({ status: 200, resolved: true });
  });

  it("refuses when the address cannot be determined", async () => {
    process.env.KENER_ADMIN_ALLOWLIST = "192.168.178.0/24";
    const unknown = () => {
      throw new Error("Could not determine clientAddress");
    };
    expect(await request("/(manage)/manage/app/monitors", unknown)).toEqual({ status: 403, resolved: false });
  });

  it("parses the list again when the variable changes", async () => {
    process.env.KENER_ADMIN_ALLOWLIST = "10.0.0.0/8";
    expect((await request("/(manage)/manage/app/monitors", "192.168.178.7")).status).toBe(403);
    process.env.KENER_ADMIN_ALLOWLIST = "192.168.178.0/24";
    expect((await request("/(manage)/manage/app/monitors", "192.168.178.7")).status).toBe(200);
  });
});

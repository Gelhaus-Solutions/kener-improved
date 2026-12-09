import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// KENER-63: the page password and viewer code limits, against a Redis stand-in
// that counts like the real one and can be taken away.

const redis = vi.hoisted(() => ({ counts: new Map<string, number>(), down: false }));
vi.mock("$lib/server/redisConnector", () => ({
  redisConnection: () => {
    if (redis.down) throw new Error("connect ECONNREFUSED");
    return {
      incr: async (key: string) => {
        const count = (redis.counts.get(key) ?? 0) + 1;
        redis.counts.set(key, count);
        return count;
      },
      expire: async () => 1,
    };
  },
}));
const page = vi.hoisted(() => ({ hash: "" }));
vi.mock("$lib/server/db/db", () => ({
  default: {
    getPageByPath: async (path: string) =>
      path === "secret"
        ? { id: 7, page_path: "secret", visibility: "PASSWORD", access_password_expires_at: null, access_epoch: 0 }
        : undefined,
    getPageAccessSecret: async () => page.hash,
    getViewerByEmail: async () => undefined,
  },
}));

import { HashPassword } from "../controllers/commonController";
import { checkInboundRateLimit } from "../inbound/rateLimit";
import {
  AddressNetwork,
  CODES_PER_EMAIL,
  CODES_PER_EMAIL_AND_NETWORK,
  PAGE_UNLOCKS_PER_WINDOW,
  SIGNIN_TRIES_PER_NETWORK,
} from "./signinLimits";
import { RequestViewerCode, UnlockPage } from "./viewerAuth";

beforeAll(async () => {
  page.hash = await HashPassword("correct horse");
});

beforeEach(() => {
  redis.counts.clear();
  redis.down = false;
});

describe("the network a limit counts", () => {
  it("is an IPv4 address itself, and an IPv6 address's /64", () => {
    expect(AddressNetwork("203.0.113.5")).toBe("203.0.113.5");
    expect(AddressNetwork("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(AddressNetwork("2001:0db8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
    expect(AddressNetwork("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
    expect(AddressNetwork("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(AddressNetwork("fe80::1%en0")).toBe("fe80:0:0:0::/64");
    expect(AddressNetwork(null)).toBe("unknown");
  });
});

describe("the page password", () => {
  it("stops a host that tries each password from a new address in its /64", async () => {
    for (let i = 0; i < SIGNIN_TRIES_PER_NETWORK; i++) {
      expect(await UnlockPage("secret", "guess", `2001:db8:1:2::${(i + 1).toString(16)}`)).toEqual({
        ok: false,
        reason: "wrong",
      });
    }
    expect(await UnlockPage("secret", "correct horse", "2001:db8:1:2::ff")).toEqual({
      ok: false,
      reason: "throttled",
    });
    expect((await UnlockPage("secret", "correct horse", "2001:db8:9:9::1")).ok).toBe(true);
  });

  it("stops every network once the page has had its tries", async () => {
    const pageKey = /^inbound:rl:page-unlock:7:\d+$/;
    await UnlockPage("secret", "guess", "198.51.100.1");
    for (const key of redis.counts.keys()) if (pageKey.test(key)) redis.counts.set(key, PAGE_UNLOCKS_PER_WINDOW);
    expect(await UnlockPage("secret", "correct horse", "192.0.2.77")).toEqual({ ok: false, reason: "throttled" });
  });

  it("refuses when Redis cannot be reached, where inbound alerts still pass", async () => {
    redis.down = true;
    expect(await UnlockPage("secret", "correct horse", "192.0.2.1")).toEqual({ ok: false, reason: "throttled" });
    expect((await checkInboundRateLimit("alert-token")).allowed).toBe(true);
  });
});

describe("the viewer code", () => {
  it("is still sent to the viewer while another network asks for their address", async () => {
    for (let i = 0; i < SIGNIN_TRIES_PER_NETWORK; i++) await RequestViewerCode("reader@example.com", "203.0.113.9");
    expect((await RequestViewerCode("reader@example.com", "203.0.113.9")).throttled).toBe(true);
    expect((await RequestViewerCode("reader@example.com", "2001:db8:7:7::1")).throttled).toBe(false);
  });

  it("is sent to one address only so often from one network", async () => {
    for (let i = 0; i < CODES_PER_EMAIL_AND_NETWORK; i++) {
      expect((await RequestViewerCode("reader@example.com", `2001:db8:1:2::${i + 1}`)).throttled).toBe(false);
    }
    expect((await RequestViewerCode("reader@example.com", "2001:db8:1:2::ff")).throttled).toBe(true);
    expect((await RequestViewerCode("other@example.com", "2001:db8:1:2::ff")).throttled).toBe(false);
  });

  it("is emailed to one address only so often, whatever network asks", async () => {
    for (let i = 0; i < CODES_PER_EMAIL; i++) {
      expect((await RequestViewerCode("reader@example.com", `198.51.100.${i + 1}`)).throttled).toBe(false);
    }
    expect((await RequestViewerCode("Reader@Example.com", "192.0.2.1")).throttled).toBe(true);
    expect((await RequestViewerCode("other@example.com", "192.0.2.1")).throttled).toBe(false);
    expect([...redis.counts.keys()].some((key) => key.includes("example.com"))).toBe(false);
  });
});

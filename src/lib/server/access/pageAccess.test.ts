import { describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { DecidePageAccess, PageVisibilityOf, RestrictedMonitorTags, type PageGate, type Reader } from "./pageAccess";
import {
  PageGrantCookieName,
  PageGrantsFromCookies,
  ReadPageGrant,
  ReadViewerToken,
  SignPageGrant,
  SignViewerToken,
} from "./accessTokens";
import { ReaderTargetFor } from "../http/readerAccess";
import { readSessionToken } from "../controllers/sessionController";

// KENER-63: the rules, without a database.

const NOW = 1_800_000_000;

function page(overrides: Partial<PageGate> = {}): PageGate {
  return {
    id: 7,
    visibility: "PASSWORD",
    has_access_password: true,
    access_password_expires_at: null,
    access_epoch: 3,
    access_cidrs: null,
    ...overrides,
  };
}

function reader(overrides: Partial<Reader> = {}): Reader {
  return {
    isAdmin: false,
    viewerPageIds: new Set(),
    unlocked: new Map(),
    address: "198.51.100.9",
    now: NOW,
    ...overrides,
  };
}

describe("who may open a page", () => {
  it("opens a public page to anyone", () => {
    expect(DecidePageAccess(page({ visibility: "PUBLIC" }), reader())).toEqual({ open: true });
  });

  it("asks an anonymous reader for the password, or for viewer sign-in", () => {
    expect(DecidePageAccess(page(), reader())).toEqual({ open: false, via: "password" });
    expect(DecidePageAccess(page({ visibility: "VIEWERS" }), reader())).toEqual({ open: false, via: "viewer" });
  });

  it("opens a password page to a grant carrying the current epoch only", () => {
    expect(DecidePageAccess(page(), reader({ unlocked: new Map([[7, 3]]) })).open).toBe(true);
    // The password changed since: the old grant carries epoch 2.
    expect(DecidePageAccess(page(), reader({ unlocked: new Map([[7, 2]]) })).open).toBe(false);
    // A grant for another page opens nothing here.
    expect(DecidePageAccess(page(), reader({ unlocked: new Map([[8, 3]]) })).open).toBe(false);
  });

  it("closes a password page once its password expires, grants included", () => {
    const expired = page({ access_password_expires_at: NOW - 1 });
    expect(DecidePageAccess(expired, reader({ unlocked: new Map([[7, 3]]) })).open).toBe(false);
    const live = page({ access_password_expires_at: NOW + 60 });
    expect(DecidePageAccess(live, reader({ unlocked: new Map([[7, 3]]) })).open).toBe(true);
  });

  it("does not let a grant open a password page whose password was removed", () => {
    expect(DecidePageAccess(page({ has_access_password: false }), reader({ unlocked: new Map([[7, 3]]) })).open).toBe(
      false,
    );
  });

  it("does not let a password grant open a viewers page", () => {
    expect(DecidePageAccess(page({ visibility: "VIEWERS" }), reader({ unlocked: new Map([[7, 3]]) })).open).toBe(false);
  });

  it("opens a private page to a viewer granted it, and to an admin", () => {
    expect(DecidePageAccess(page({ visibility: "VIEWERS" }), reader({ viewerPageIds: new Set([7]) })).open).toBe(true);
    expect(DecidePageAccess(page({ visibility: "VIEWERS" }), reader({ viewerPageIds: new Set([8]) })).open).toBe(false);
    expect(DecidePageAccess(page({ visibility: "VIEWERS" }), reader({ isAdmin: true })).open).toBe(true);
  });

  it("opens a private page to an address on its allowlist", () => {
    const listed = page({ access_cidrs: "10.0.0.0/8, 198.51.100.0/24" });
    expect(DecidePageAccess(listed, reader()).open).toBe(true);
    expect(DecidePageAccess(listed, reader({ address: "203.0.113.1" })).open).toBe(false);
    expect(DecidePageAccess(listed, reader({ address: null })).open).toBe(false);
  });

  it("reads an unknown visibility as the strictest", () => {
    expect(PageVisibilityOf("public")).toBe("VIEWERS");
    expect(PageVisibilityOf(null)).toBe("PUBLIC");
    expect(DecidePageAccess(page({ visibility: "typo" }), reader({ unlocked: new Map([[7, 3]]) })).open).toBe(false);
  });
});

describe("which monitors a reader may not read", () => {
  const memberships = [
    { page_id: 1, monitor_tag: "pub" },
    { page_id: 1, monitor_tag: "shared" },
    { page_id: 2, monitor_tag: "shared" },
    { page_id: 2, monitor_tag: "priv" },
    { page_id: 3, monitor_tag: "vip" },
  ];

  it("restricts a monitor only on closed pages, never one also on an open page", () => {
    expect([...RestrictedMonitorTags(memberships, new Set([2, 3]))].sort()).toEqual(["priv", "vip"]);
  });

  it("restricts nothing once the pages are open", () => {
    expect(RestrictedMonitorTags(memberships, new Set()).size).toBe(0);
    expect([...RestrictedMonitorTags(memberships, new Set([3]))]).toEqual(["vip"]);
  });

  it("leaves a monitor on no page alone", () => {
    expect(RestrictedMonitorTags(memberships, new Set([1, 2, 3])).has("loose")).toBe(false);
  });
});

describe("the access cookies", () => {
  it("round-trips a page grant", () => {
    const token = SignPageGrant({ pid: 7, oid: 1, epoch: 3 }, 60);
    expect(ReadPageGrant(token)).toEqual({ typ: "page-access", pid: 7, oid: 1, epoch: 3 });
  });

  it("takes no token of another kind for a grant, a viewer or an admin session", () => {
    const grant = SignPageGrant({ pid: 7, oid: 1, epoch: 3 }, 60);
    const viewer = SignViewerToken({ sid: "s".repeat(32), vid: 4, oid: 1 }, 60);
    expect(ReadViewerToken(grant)).toBeNull();
    expect(ReadPageGrant(viewer)).toBeNull();
    // A viewer cookie presented as `kener-user` is not an admin session.
    expect(readSessionToken(viewer)).toBeNull();
    expect(readSessionToken(grant)).toBeNull();
    const forged = jwt.sign({ typ: "page-access", pid: 7, oid: 1, epoch: 3 }, "another-secret");
    expect(ReadPageGrant(forged)).toBeNull();
  });

  it("reads only grants of this org, under their own page's cookie name", () => {
    const here = SignPageGrant({ pid: 7, oid: 1, epoch: 3 }, 60);
    const elsewhere = SignPageGrant({ pid: 9, oid: 2, epoch: 0 }, 60);
    const grants = PageGrantsFromCookies(
      [
        { name: PageGrantCookieName(7), value: here },
        { name: PageGrantCookieName(9), value: elsewhere },
        // Page 7's grant copied under page 8's name opens neither.
        { name: PageGrantCookieName(8), value: here },
        { name: "kener-user", value: here },
      ],
      1,
    );
    expect([...grants.entries()]).toEqual([[7, 3]]);
  });
});

describe("what a public route exposes", () => {
  it("maps the home routes to the home page, or the page bound to the host", () => {
    expect(ReaderTargetFor("/(kener)", {}, undefined)).toEqual({ kind: "page", pagePath: "", feed: false });
    expect(ReaderTargetFor("/(kener)/rss.xml", {}, "status")).toEqual({ kind: "page", pagePath: "status", feed: true });
    expect(ReaderTargetFor("/(kener)/events/[MMMM]-[YYYY]", {}, undefined)?.kind).toBe("page");
  });

  it("maps every route under a page path to that page", () => {
    expect(ReaderTargetFor("/(kener)/[page_path]", { page_path: "ops" }, undefined)).toEqual({
      kind: "page",
      pagePath: "ops",
      feed: false,
    });
    expect(ReaderTargetFor("/(kener)/[page_path]/rss.xml", { page_path: "ops" }, undefined)?.feed).toBe(true);
    expect(ReaderTargetFor("/(kener)/[page_path]/maintenances.ics", { page_path: "ops" }, undefined)?.feed).toBe(true);
    expect(ReaderTargetFor("/(kener)/[page_path]/history", { page_path: "ops" }, undefined)?.feed).toBe(false);
  });

  it("maps badges, embeds and monitor pages to their monitor", () => {
    expect(ReaderTargetFor("/(kener)/badge/[tag]/status", { tag: "api" }, undefined)).toEqual({
      kind: "monitor",
      name: "api",
      feed: true,
    });
    expect(ReaderTargetFor("/(kener)/badge/[tag]/dot", { tag: "_" }, undefined)).toBeNull();
    expect(ReaderTargetFor("/(embed)/embed/monitor-[tag]", { tag: "api" }, undefined)?.kind).toBe("monitor");
    expect(ReaderTargetFor("/(embed)/embed/latency-[tag]", { tag: "api" }, undefined)?.kind).toBe("monitor");
    expect(ReaderTargetFor("/(kener)/monitors/[monitor_tag]/rss.xml", { monitor_tag: "api" }, undefined)?.feed).toBe(
      true,
    );
  });

  it("leaves the dashboard, the sign-in pages and the API alone", () => {
    expect(ReaderTargetFor("/(manage)/manage/app/pages", {}, undefined)).toBeNull();
    expect(ReaderTargetFor("/(account)/account/signin", {}, undefined)).toBeNull();
    expect(ReaderTargetFor("/(api)/api/v4/pages/[page_path]", { page_path: "ops" }, undefined)).toBeNull();
  });
});

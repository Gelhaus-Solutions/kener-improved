import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// KENER-63: private pages end to end, against a real (in-memory) database.
//
// Fixture, one org:
//   home ""        PUBLIC    pub
//   "open"         PUBLIC    pub, shared
//   "secret"       PASSWORD  shared, priv
//   "members"      VIEWERS   vip
//   no page                  loose

vi.mock("$lib/server/db/db", async () => {
  const { default: DbImpl } = await import("$lib/server/db/dbimpl");
  return {
    default: new DbImpl({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true }),
  };
});
vi.mock("$lib/server/cache/cache", () => ({
  getCache: async (_key: string, fetcher?: () => unknown) => (fetcher ? await fetcher() : null),
  setCache: async () => {},
  deleteCache: async () => {},
}));
// Redis is not here; the limiter is a counter the tests can see.
const limiter = vi.hoisted(() => ({ calls: 0, allowed: true }));
vi.mock("$lib/server/inbound/rateLimit", () => ({
  checkInboundRateLimit: async () => {
    limiter.calls++;
    return { allowed: limiter.allowed, retryAfter: 60 };
  },
}));
// Email goes nowhere; `hold` keeps a send from ever finishing.
const mail = vi.hoisted(() => ({ hold: false, codes: [] as string[] }));
vi.mock("$lib/server/notification/email_notification", () => ({
  default: async (_html: string, _subject: string, vars: { email_code: string }) => {
    mail.codes.push(vars.email_code);
    if (mail.hold) await new Promise(() => {});
  },
}));
vi.mock("$lib/server/controllers/emailController", async (original) => ({
  ...(await original<typeof import("$lib/server/controllers/emailController")>()),
  IsEmailSetup: () => true,
}));
// The admin session is decided by a flag rather than a signed-in user.
const admin = vi.hoisted(() => ({ signedIn: false }));
vi.mock("$lib/server/controllers/userController", async (original) => ({
  ...(await original<typeof import("$lib/server/controllers/userController")>()),
  GetLoggedInSession: async () => (admin.signedIn ? ({ id: 1 } as never) : null),
  CanSeeHiddenMonitors: async (user: unknown) => !!user,
}));

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID, runWithOrg } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { InvalidateSiteDataCache } from "$lib/server/cache/siteDataCache";
import { seed as seedSiteData } from "../../../../seeds/site_data";
import { CurrentReaderAccess, RunAsReader, ResolveViewer, type ReaderSources } from "./readerAccess";
import { readerAccessHandle } from "../http/readerAccess";
import { ThrowIfGated } from "./gate";
import { GetPageAccess, SavePageViewer, SetPageAccess, DeletePageViewer } from "./pageAccessAdmin";
import {
  HashViewerCode,
  UnlockPage,
  VerifyViewerCode,
  RequestViewerCode,
  VIEWER_CODE_MAX_ATTEMPTS,
} from "./viewerAuth";
import { PageGrantCookieName, SignViewerToken, VIEWER_COOKIE } from "./accessTokens";
import { ResolveVisiblePublicMonitor, GetVisiblePublicMonitorsByTags } from "../controllers/publicMonitorResolver";
import { GetSwitcherPages, UpdatePage } from "../controllers/pagesController";
import { renderRssFeedResponse } from "../rss";
import { GET as sitemap } from "../../../routes/(kener)/sitemap.xml/+server";
import { load as incidentLoad } from "../../../routes/(kener)/incidents/[incident_id]/+page.server";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const NOW = Math.floor(Date.now() / 1000);

let ids: Record<string, number> = {};

/** A cookie jar standing in for SvelteKit's. */
function jar(cookies: Record<string, string> = {}) {
  return {
    get: (name: string) => cookies[name],
    getAll: () => Object.entries(cookies).map(([name, value]) => ({ name, value })),
  };
}

function sources(cookies: Record<string, string> = {}, address: string | null = "203.0.113.5"): ReaderSources {
  return { cookies: jar(cookies) as never, address, isAdmin: async () => false };
}

function asReader<T>(cookies: Record<string, string>, fn: () => Promise<T>, address?: string | null): Promise<T> {
  return RunAsReader(sources(cookies, address === undefined ? "203.0.113.5" : address), fn);
}

/** Runs the hook for a route, with a resolve that records whether it ran. */
async function hook(routeId: string, params: Record<string, string>, cookies: Record<string, string> = {}) {
  const locals: App.Locals = {};
  let resolved = false;
  const response = await readerAccessHandle({
    event: {
      route: { id: routeId },
      params,
      locals,
      cookies: jar(cookies),
      getClientAddress: () => "203.0.113.5",
      url: new URL("https://status.example.com/"),
    } as never,
    resolve: async () => {
      resolved = true;
      // A load that respects the gate answers 401 itself.
      try {
        ThrowIfGated(locals);
      } catch (e) {
        return new Response("gate", { status: (e as { status: number }).status });
      }
      return new Response("ok", { status: 200 });
    },
  });
  return { response, resolved, locals };
}

const migrationSource = {
  getMigrations: async () => Object.keys(migrations).sort(),
  getMigrationName: (name: string) => name.slice("/migrations/".length),
  getMigration: async (name: string) => migrations[name],
};

beforeAll(async () => {
  enterOrg(DEFAULT_ORG_ID);
  await knex.migrate.latest({ migrationSource });
  await knex("site_data").del();
  await seedSiteData(knex);
  await knex("pages").del();
  for (const tag of ["pub", "shared", "priv", "vip", "loose"]) {
    await knex("monitors").insert({
      tag,
      slug: tag,
      name: tag.toUpperCase(),
      status: "ACTIVE",
      is_hidden: "NO",
      monitor_type: "NONE",
      type_data: "{}",
      cron: "* * * * *",
    });
  }
  const pages: [string, string, string[]][] = [
    ["", "Home", ["pub"]],
    ["open", "Open", ["pub", "shared"]],
    ["secret", "Secret", ["shared", "priv"]],
    ["members", "Members", ["vip"]],
  ];
  for (const [path, title, tags] of pages) {
    const [id] = await knex("pages").insert({ page_path: path, page_title: title, page_header: title });
    ids[path || "home"] = id;
    for (const tag of tags) await knex("pages_monitors").insert({ page_id: id, monitor_tag: tag });
  }
  await SetPageAccess({ id: ids.secret, visibility: "PASSWORD", password: "correct horse" });
  await SetPageAccess({ id: ids.members, visibility: "VIEWERS" });
});

beforeEach(() => {
  admin.signedIn = false;
  limiter.allowed = true;
});

afterAll(async () => {
  await knex.destroy();
});

describe("the monitor rule: private unless also on an open page", () => {
  it("hides from an anonymous reader only the monitors on closed pages alone", async () => {
    const access = await asReader({}, CurrentReaderAccess);
    expect([...access.restrictedTags].sort()).toEqual(["priv", "vip"]);
    expect(await asReader({}, () => ResolveVisiblePublicMonitor("priv"))).toBeUndefined();
    expect((await asReader({}, () => ResolveVisiblePublicMonitor("shared")))?.tag).toBe("shared");
    expect((await asReader({}, () => ResolveVisiblePublicMonitor("loose")))?.tag).toBe("loose");
    const visible = await asReader({}, () => GetVisiblePublicMonitorsByTags(["pub", "priv", "vip", "shared"]));
    expect(visible.map((m) => m.tag).sort()).toEqual(["pub", "shared"]);
  });

  it("treats a request outside any reader scope as anonymous", async () => {
    expect(await ResolveVisiblePublicMonitor("vip")).toBeUndefined();
  });

  it("shows an admin of the org everything", async () => {
    const access = await RunAsReader({ ...sources(), isAdmin: async () => true }, CurrentReaderAccess);
    expect(access.restrictedTags.size).toBe(0);
    expect(access.closedPageIds.size).toBe(0);
  });
});

describe("a private page answers 401 anonymously, its badge and feeds included", () => {
  it("refuses the page's feeds before they run", async () => {
    for (const route of ["/(kener)/[page_path]/rss.xml", "/(kener)/[page_path]/maintenances.ics"]) {
      const { response, resolved } = await hook(route, { page_path: "secret" });
      expect(response.status).toBe(401);
      expect(resolved).toBe(false);
    }
  });

  it("refuses the badge and embed of a monitor only on closed pages", async () => {
    for (const [route, params] of [
      ["/(kener)/badge/[tag]/status", { tag: "priv" }],
      ["/(kener)/badge/[tag]/dot", { tag: "vip" }],
      ["/(embed)/embed/monitor-[tag]", { tag: "priv" }],
      ["/(kener)/monitors/[monitor_tag]/rss.xml", { monitor_tag: "priv" }],
    ] as const) {
      const { response, resolved } = await hook(route, params);
      expect(response.status, route).toBe(401);
      expect(resolved).toBe(false);
    }
  });

  it("serves the badge of a monitor that is also on an open page", async () => {
    const { response, resolved } = await hook("/(kener)/badge/[tag]/status", { tag: "shared" });
    expect(resolved).toBe(true);
    expect(response.status).toBe(200);
  });

  it("answers the page itself with 401 and the way in, never with its content", async () => {
    const { response, locals } = await hook("/(kener)/[page_path]", { page_path: "secret" });
    expect(response.status).toBe(401);
    expect(locals.readerGate).toEqual({ via: "password", pagePath: "secret", pageTitle: "Secret" });
    expect((await hook("/(kener)/[page_path]", { page_path: "members" })).locals.readerGate?.via).toBe("viewer");
  });

  it("replaces a response that forgot the gate with a bare 401", async () => {
    const response = await readerAccessHandle({
      event: {
        route: { id: "/(kener)/[page_path]/history" },
        params: { page_path: "secret" },
        locals: {},
        cookies: jar(),
        getClientAddress: () => "203.0.113.5",
        url: new URL("https://status.example.com/"),
      } as never,
      resolve: async () => new Response("the page's data", { status: 200 }),
    });
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("Unauthorized");
  });

  it("feeds and lists without a page leave the closed pages' monitors out", async () => {
    await knex("incidents").insert({
      id: 501,
      title: "Private outage",
      start_date_time: NOW - 3600,
      status: "OPEN",
      state: "INVESTIGATING",
      incident_type: "INCIDENT",
      is_global: "NO",
    });
    await knex("incident_monitors").insert({ incident_id: 501, monitor_tag: "priv", monitor_impact: "DOWN" });
    const feed = async () =>
      (
        await renderRssFeedResponse({
          scope: { type: "page", pagePath: null },
          feedPath: "/rss.xml",
          requestHost: "status.example.com",
          forwardedProto: "https",
        })
      ).text();
    expect(await asReader({}, feed)).not.toContain("Private outage");
    expect(await RunAsReader({ ...sources(), isAdmin: async () => true }, feed)).toContain("Private outage");

    const incident = () =>
      incidentLoad({
        params: { incident_id: "501" },
        parent: async () => ({ canSeeHiddenMonitors: false }),
      } as never);
    await expect(asReader({}, incident)).rejects.toMatchObject({ status: 404 });
  });

  it("marks an open private page noindex and private", async () => {
    admin.signedIn = true;
    const { response } = await hook("/(kener)/[page_path]", { page_path: "secret" });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-robots-tag")).toContain("noindex");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("keeps closed pages out of the page switcher and private pages out of the sitemap", async () => {
    const listed = await asReader({}, GetSwitcherPages);
    expect(listed.map((p) => p.page_path).sort()).toEqual(["", "open"]);

    await knex("site_data")
      .where({ key: "sitemap" })
      .update({ value: JSON.stringify({ mode: "auto", urls: [] }) });
    InvalidateSiteDataCache();
    admin.signedIn = true;
    const xml = await (
      await RunAsReader({ ...sources(), isAdmin: async () => true }, () =>
        sitemap({
          request: new Request("https://status.example.com/sitemap.xml", {
            headers: { host: "status.example.com", "x-forwarded-proto": "https" },
          }),
          locals: {},
        } as never),
      )
    ).text();
    expect(xml).toContain("/open");
    expect(xml).not.toContain("/secret");
    expect(xml).not.toContain("/members");
    expect(xml).not.toContain("/monitors/priv");
    expect(xml).toContain("/monitors/shared");
  });
});

describe("mode one: the page password", () => {
  it("opens the page with the right password and not the wrong one", async () => {
    expect(await UnlockPage("secret", "wrong password", "203.0.113.5")).toEqual({ ok: false, reason: "wrong" });
    const result = await UnlockPage("secret", "correct horse", "203.0.113.5");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cookie.name).toBe(PageGrantCookieName(ids.secret));

    const cookies = { [result.cookie.name]: result.cookie.value };
    const access = await asReader(cookies, CurrentReaderAccess);
    expect(access.closedPageIds.has(ids.secret)).toBe(false);
    // `priv` is readable now; `vip` still is not.
    expect([...access.restrictedTags]).toEqual(["vip"]);
    const { response } = await hook("/(kener)/[page_path]/rss.xml", { page_path: "secret" }, cookies);
    expect(response.status).toBe(200);
  });

  it("does not open a viewers page or a public page's neighbours with a password", async () => {
    expect((await UnlockPage("members", "correct horse", null)).ok).toBe(false);
    expect((await UnlockPage("open", "correct horse", null)).ok).toBe(false);
  });

  it("stops when the limiter says so, before checking the password", async () => {
    limiter.allowed = false;
    expect(await UnlockPage("secret", "correct horse", "203.0.113.5")).toEqual({ ok: false, reason: "throttled" });
  });

  it("ends every grant when the password changes", async () => {
    const before = await UnlockPage("secret", "correct horse", null);
    if (!before.ok) throw new Error("unlock failed");
    await SetPageAccess({ id: ids.secret, visibility: "PASSWORD", password: "battery staple" });
    const access = await asReader({ [before.cookie.name]: before.cookie.value }, CurrentReaderAccess);
    expect(access.closedPageIds.has(ids.secret)).toBe(true);
    expect((await UnlockPage("secret", "correct horse", null)).ok).toBe(false);
    expect((await UnlockPage("secret", "battery staple", null)).ok).toBe(true);
  });

  it("closes the page when the password expires", async () => {
    const grant = await UnlockPage("secret", "battery staple", null);
    if (!grant.ok) throw new Error("unlock failed");
    await SetPageAccess({ id: ids.secret, visibility: "PASSWORD", password_expires_at: NOW - 1 });
    const access = await asReader({ [grant.cookie.name]: grant.cookie.value }, CurrentReaderAccess);
    expect(access.closedPageIds.has(ids.secret)).toBe(true);
    expect((await UnlockPage("secret", "battery staple", null)).ok).toBe(false);
    await SetPageAccess({ id: ids.secret, visibility: "PASSWORD", password_expires_at: null });
  });

  it("opens the page to an address on its allowlist", async () => {
    await SetPageAccess({ id: ids.secret, visibility: "PASSWORD", cidrs: "10.20.0.0/16" });
    expect((await asReader({}, CurrentReaderAccess, "10.20.3.4")).closedPageIds.has(ids.secret)).toBe(false);
    expect((await asReader({}, CurrentReaderAccess, "10.21.3.4")).closedPageIds.has(ids.secret)).toBe(true);
    await expect(SetPageAccess({ id: ids.secret, visibility: "PASSWORD", cidrs: "not-a-range" })).rejects.toThrow(
      /not-a-range/,
    );
    await SetPageAccess({ id: ids.secret, visibility: "PASSWORD", cidrs: "" });
  });

  it("refuses a password page without a password, and a short password", async () => {
    await expect(SetPageAccess({ id: ids.open, visibility: "PASSWORD" })).rejects.toThrow(/needs a password/);
    await expect(SetPageAccess({ id: ids.open, visibility: "PASSWORD", password: "short" })).rejects.toThrow(
      /at least 8/,
    );
  });

  it("never hands the hash out with a page, and the page editor cannot write access", async () => {
    const page = await db.getPageById(ids.secret);
    expect(page).not.toHaveProperty("access_password_hash");
    expect(page?.has_access_password).toBe(true);
    expect(await GetPageAccess(ids.secret)).toEqual({
      id: ids.secret,
      visibility: "PASSWORD",
      has_password: true,
      password_expires_at: null,
      cidrs: "",
    });
    await UpdatePage(ids.secret, { page_title: "Secret", visibility: "PUBLIC", has_access_password: false } as never);
    expect((await GetPageAccess(ids.secret)).visibility).toBe("PASSWORD");
  });
});

describe("mode two: viewer accounts", () => {
  let viewerId = 0;

  async function codeFor(id: number, code = "123456") {
    await db.setViewerLoginCode(id, HashViewerCode(id, code), NOW + 600);
  }

  beforeAll(async () => {
    viewerId = (await SavePageViewer({ email: "Reader@Example.com", name: "Reader", page_ids: [ids.members] })).id;
  });

  it("signs a viewer in with the emailed code and opens their pages", async () => {
    await codeFor(viewerId);
    expect((await VerifyViewerCode("reader@example.com", "654321", { ip: null, userAgent: null })).ok).toBe(false);
    const result = await VerifyViewerCode(" READER@example.com ", "123456", { ip: null, userAgent: "test" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cookie.name).toBe(VIEWER_COOKIE);

    const cookies = { [VIEWER_COOKIE]: result.cookie.value };
    const access = await asReader(cookies, CurrentReaderAccess);
    expect(access.viewer?.email).toBe("reader@example.com");
    expect(access.closedPageIds.has(ids.members)).toBe(false);
    // Granted "members" only: the password page stays closed.
    expect(access.closedPageIds.has(ids.secret)).toBe(true);
    expect((await hook("/(kener)/badge/[tag]/status", { tag: "vip" }, cookies)).response.status).toBe(200);

    // The code is spent.
    expect((await VerifyViewerCode("reader@example.com", "123456", { ip: null, userAgent: null })).ok).toBe(false);
  });

  it("voids the code after too many wrong tries", async () => {
    await codeFor(viewerId);
    for (let i = 0; i < VIEWER_CODE_MAX_ATTEMPTS; i++) {
      await VerifyViewerCode("reader@example.com", "000000", { ip: null, userAgent: null });
    }
    expect((await VerifyViewerCode("reader@example.com", "123456", { ip: null, userAgent: null })).ok).toBe(false);
  });

  it("stores a code only for an active viewer who holds a page, and says the same either way", async () => {
    await db.setViewerLoginCode(viewerId, null, null);
    const stranger = await RequestViewerCode("nobody@example.com", null);
    await stranger.delivery;
    const viewer = await RequestViewerCode("reader@example.com", null);
    expect(viewer.throttled).toBe(stranger.throttled);
    await viewer.delivery;
    expect((await db.getViewerById(viewerId))?.login_code_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("answers a viewer's code request before the email is sent", async () => {
    mail.hold = true;
    mail.codes = [];
    try {
      // With the send held forever, an answer that waited for it would never come.
      expect((await RequestViewerCode("reader@example.com", null)).throttled).toBe(false);
      await vi.waitFor(() => expect(mail.codes).toHaveLength(1));
    } finally {
      mail.hold = false;
    }
    const code = mail.codes[0];
    expect((await VerifyViewerCode("reader@example.com", code, { ip: null, userAgent: null })).ok).toBe(true);
  });

  it("holds the try cap when the tries come in parallel", async () => {
    await codeFor(viewerId);
    const tries = [...Array(VIEWER_CODE_MAX_ATTEMPTS * 2 - 1).fill("000000"), "123456"].map((code) =>
      VerifyViewerCode("reader@example.com", code, { ip: null, userAgent: null }),
    );
    expect((await Promise.all(tries)).filter((r) => r.ok)).toEqual([]);
    expect((await db.getViewerById(viewerId))?.login_code_attempts).toBe(VIEWER_CODE_MAX_ATTEMPTS);
  });

  it("opens one session for one code, however many requests carry it", async () => {
    await codeFor(viewerId);
    const results = await Promise.all(
      [1, 2, 3].map(() => VerifyViewerCode("reader@example.com", "123456", { ip: null, userAgent: null })),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("stops code tries when the limiter says so, before reading the viewer", async () => {
    await codeFor(viewerId);
    limiter.allowed = false;
    expect(await VerifyViewerCode("reader@example.com", "123456", { ip: null, userAgent: null })).toEqual({
      ok: false,
      reason: "throttled",
    });
  });

  it("ends the viewer's sessions when disabled or when a page is taken away", async () => {
    await codeFor(viewerId);
    const signedIn = await VerifyViewerCode("reader@example.com", "123456", { ip: null, userAgent: null });
    if (!signedIn.ok) throw new Error("sign-in failed");
    const cookies = { [VIEWER_COOKIE]: signedIn.cookie.value };
    expect(await asReader(cookies, () => ResolveViewer(jar(cookies), NOW))).not.toBeNull();

    await SavePageViewer({ id: viewerId, email: "reader@example.com", page_ids: [] });
    expect(await asReader(cookies, () => ResolveViewer(jar(cookies), NOW))).toBeNull();
    await SavePageViewer({ id: viewerId, email: "reader@example.com", page_ids: [ids.members] });

    await codeFor(viewerId);
    const again = await VerifyViewerCode("reader@example.com", "123456", { ip: null, userAgent: null });
    if (!again.ok) throw new Error("sign-in failed");
    await SavePageViewer({ id: viewerId, email: "reader@example.com", status: "DISABLED", page_ids: [ids.members] });
    const after = { [VIEWER_COOKIE]: again.cookie.value };
    expect((await asReader(after, CurrentReaderAccess)).closedPageIds.has(ids.members)).toBe(true);
    await SavePageViewer({ id: viewerId, email: "reader@example.com", status: "ACTIVE", page_ids: [ids.members] });
  });

  it("does not take a viewer cookie minted for another org, even naming a live session", async () => {
    await codeFor(viewerId);
    const signedIn = await VerifyViewerCode("reader@example.com", "123456", { ip: null, userAgent: null });
    if (!signedIn.ok) throw new Error("sign-in failed");
    const live = await ResolveViewer(jar({ [VIEWER_COOKIE]: signedIn.cookie.value }), NOW);
    expect(live).not.toBeNull();
    const elsewhere = SignViewerToken({ sid: live!.sessionId, vid: viewerId, oid: 2 }, 60);
    expect(await ResolveViewer(jar({ [VIEWER_COOKIE]: elsewhere }), NOW)).toBeNull();
  });

  it("refuses the viewer's cookie once the viewer is disabled straight in the table", async () => {
    await codeFor(viewerId);
    const signedIn = await VerifyViewerCode("reader@example.com", "123456", { ip: null, userAgent: null });
    if (!signedIn.ok) throw new Error("sign-in failed");
    const cookies = jar({ [VIEWER_COOKIE]: signedIn.cookie.value });
    await db.updateViewer(viewerId, { status: "DISABLED" });
    expect(await ResolveViewer(cookies, NOW)).toBeNull();
    await db.updateViewer(viewerId, { status: "ACTIVE" });
    expect(await ResolveViewer(cookies, NOW)).not.toBeNull();
  });

  it("never makes a viewer an admin: not a user, not listed, not a session", async () => {
    await codeFor(viewerId);
    const signedIn = await VerifyViewerCode("reader@example.com", "123456", { ip: null, userAgent: null });
    if (!signedIn.ok) throw new Error("sign-in failed");
    const users = await runWithOrg(DEFAULT_ORG_ID, () => db.getAllUsers());
    expect(users.map((u) => u.email)).not.toContain("reader@example.com");
    // The admin session reader, handed the viewer's cookie as `kener-user`, finds no one.
    const { ResolveSession } = await import("../controllers/sessionController");
    expect(await ResolveSession(jar({ "kener-user": signedIn.cookie.value }) as never)).toBeNull();
  });

  it("deletes a viewer with their grants and sessions", async () => {
    const other = await SavePageViewer({ email: "gone@example.com", page_ids: [ids.members] });
    await DeletePageViewer(other.id);
    expect(await db.getViewerById(other.id)).toBeUndefined();
    expect(await db.getViewerPageIds(other.id)).toEqual([]);
  });

  it("refuses a page of another org or one that does not exist", async () => {
    await expect(SavePageViewer({ email: "x@example.com", page_ids: [99999] })).rejects.toThrow(/Page not found/);
  });
});

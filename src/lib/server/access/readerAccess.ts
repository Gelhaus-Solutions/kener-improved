import { AsyncLocalStorage } from "node:async_hooks";
import type { Cookies } from "@sveltejs/kit";
import db from "../db/db.js";
import { currentOrgIdOrDefault } from "../db/orgContext.js";
import type { PageRecord, PageViewerRecord } from "../types/db.js";
import { DecidePageAccess, RestrictedMonitorTags, type PageDecision, type Reader } from "./pageAccess.js";
import { PageGrantsFromCookies, ReadViewerToken, VIEWER_COOKIE } from "./accessTokens.js";

/**
 * KENER-63. What the reader of this request may see, worked out once per
 * request and only when something asks.
 *
 * The context is ambient, like the org: the public surfaces that must respect
 * private pages (badges, embeds, feeds, the dashboard APIs, the live stream) are
 * many and reach the check through several layers, and an argument threaded
 * through all of them is one somebody forgets. Outside any request scope (a job,
 * an API key request) the reader is anonymous, so a forgotten scope fails
 * closed.
 *
 * An org with no private page costs one indexed query per request and nothing
 * else: no session lookup, no membership read.
 */

export interface ReaderAccess {
  /** The org has at least one page that is not public. */
  gated: boolean;
  /** Every non-public page, by path, with this reader's decision on it. */
  gatedPagesByPath: Map<string, { page: PageRecord; decision: PageDecision }>;
  closedPageIds: Set<number>;
  /** Monitors on a page closed to this reader and on no page open to it. */
  restrictedTags: Set<string>;
  viewer: PageViewerRecord | null;
}

export interface ReaderSources {
  cookies: Pick<Cookies, "get" | "getAll">;
  address: string | null;
  /** Signed in to this org's dashboard with `monitors.read`. Injected to keep this module off the user controller. */
  isAdmin: () => Promise<boolean>;
  now?: number;
}

interface Scope {
  sources: ReaderSources | null;
  memo?: Promise<ReaderAccess>;
}

const storage = new AsyncLocalStorage<Scope>();

const OPEN: ReaderAccess = {
  gated: false,
  gatedPagesByPath: new Map(),
  closedPageIds: new Set(),
  restrictedTags: new Set(),
  viewer: null,
};

/** A viewer session is touched at most once a minute. */
const VIEWER_TOUCH_SECONDS = 60;

/** The signed-in viewer and the pages granted to them, or null. */
export async function ResolveViewer(
  cookies: Pick<Cookies, "get">,
  now: number,
): Promise<{ viewer: PageViewerRecord; sessionId: string; pageIds: number[] } | null> {
  const raw = cookies.get(VIEWER_COOKIE);
  if (!raw) return null;
  const token = ReadViewerToken(raw);
  if (!token || token.oid !== currentOrgIdOrDefault()) return null;
  const live = await db.getLiveViewerSession(token.sid, now);
  if (!live || live.viewer.id !== token.vid) return null;
  await db.touchViewerSession(live.session.id, live.viewer.id, now, now - VIEWER_TOUCH_SECONDS);
  return { viewer: live.viewer, sessionId: live.session.id, pageIds: await db.getViewerPageIds(live.viewer.id) };
}

export async function ComputeReaderAccess(sources: ReaderSources | null): Promise<ReaderAccess> {
  const gatedPages = await db.getGatedPages();
  if (gatedPages.length === 0) return OPEN;

  const now = sources?.now ?? Math.floor(Date.now() / 1000);
  const orgId = currentOrgIdOrDefault();
  const [isAdmin, viewer] = sources
    ? await Promise.all([sources.isAdmin(), ResolveViewer(sources.cookies, now)])
    : [false, null];
  const reader: Reader = {
    isAdmin,
    viewerPageIds: new Set(viewer?.pageIds ?? []),
    unlocked: sources ? PageGrantsFromCookies(sources.cookies.getAll(), orgId) : new Map(),
    address: sources?.address ?? null,
    now,
  };

  const gatedPagesByPath = new Map<string, { page: PageRecord; decision: PageDecision }>();
  const closedPageIds = new Set<number>();
  for (const page of gatedPages) {
    const decision = DecidePageAccess(
      {
        id: page.id,
        visibility: page.visibility ?? null,
        has_access_password: !!page.has_access_password,
        access_password_expires_at:
          page.access_password_expires_at === null || page.access_password_expires_at === undefined
            ? null
            : Number(page.access_password_expires_at),
        access_epoch: Number(page.access_epoch ?? 0),
        access_cidrs: page.access_cidrs ?? null,
      },
      reader,
    );
    gatedPagesByPath.set(page.page_path, { page, decision });
    if (!decision.open) closedPageIds.add(page.id);
  }

  const restrictedTags =
    closedPageIds.size === 0
      ? new Set<string>()
      : RestrictedMonitorTags(await db.getPageMonitorMemberships(), closedPageIds);

  return { gated: true, gatedPagesByPath, closedPageIds, restrictedTags, viewer: viewer?.viewer ?? null };
}

/** Runs `fn` with these sources as the reader. Nested scopes start fresh. */
export function RunAsReader<T>(sources: ReaderSources | null, fn: () => Promise<T>): Promise<T> {
  return storage.run({ sources }, fn);
}

/** This request's reader access; anonymous outside a reader scope. */
export function CurrentReaderAccess(): Promise<ReaderAccess> {
  const scope = storage.getStore();
  if (!scope) return ComputeReaderAccess(null);
  if (!scope.memo) scope.memo = ComputeReaderAccess(scope.sources);
  return scope.memo;
}

/** Forgets the memo, after a sign-in or unlock changed what the request carries. */
export function ForgetReaderAccess(): void {
  const scope = storage.getStore();
  if (scope) scope.memo = undefined;
}

export async function ReaderMayReadMonitorTag(tag: string): Promise<boolean> {
  return !(await CurrentReaderAccess()).restrictedTags.has(tag);
}

/** These tags without the ones this reader may not read. */
export async function ReadableTags(tags: string[]): Promise<string[]> {
  const { restrictedTags } = await CurrentReaderAccess();
  return restrictedTags.size === 0 ? tags : tags.filter((tag) => !restrictedTags.has(tag));
}

/**
 * These incidents or maintenances without the monitors this reader may not
 * read. A global event comes back with every monitor linked to it, whatever
 * page that monitor sits on, so a list filtered by tags alone still names them.
 */
export async function WithoutRestrictedMonitors<T extends { monitors: ReadonlyArray<{ monitor_tag: string }> }>(
  events: T[],
): Promise<T[]> {
  const { restrictedTags } = await CurrentReaderAccess();
  if (restrictedTags.size === 0) return events;
  return events.map((event) =>
    event.monitors.some((m) => restrictedTags.has(m.monitor_tag))
      ? ({ ...event, monitors: event.monitors.filter((m) => !restrictedTags.has(m.monitor_tag)) } as T)
      : event,
  );
}

/**
 * For a listing whose `undefined` tag list means "every monitor": still
 * `undefined` when nothing is restricted, otherwise every active, unhidden
 * monitor the reader may read, which the listing then scopes to.
 */
export async function ReadableTagsOrAll(tags: string[] | undefined): Promise<string[] | undefined> {
  const { restrictedTags } = await CurrentReaderAccess();
  if (restrictedTags.size === 0) return tags;
  if (tags !== undefined) return tags.filter((tag) => !restrictedTags.has(tag));
  const monitors = await db.getMonitors({ status: "ACTIVE", is_hidden: "NO" });
  return monitors.map((m) => m.tag).filter((tag) => !restrictedTags.has(tag));
}

/** The decision on the page at this path, or null for a public or unknown page. */
export async function PageGateFor(pagePath: string): Promise<{ page: PageRecord; decision: PageDecision } | null> {
  const access = await CurrentReaderAccess();
  return access.gatedPagesByPath.get(pagePath) ?? null;
}

/** Whether the page at this path is private and closed to this reader. */
export async function PageClosedToReader(pagePath: string): Promise<boolean> {
  const gate = await PageGateFor(pagePath);
  return !!gate && !gate.decision.open;
}

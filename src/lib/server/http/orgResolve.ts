import type { Handle } from "@sveltejs/kit";
import db from "$lib/server/db/db";
import { runWithOrg, runAcrossOrgs, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { AuthenticateAPIKey } from "$lib/server/controllers/apiController";
import { orgPrefixOf, orgSlugOf } from "$lib/orgPath";

/**
 * Establishes the organisation for the whole of a request (I3d).
 *
 * **Why this is nearly free:** SvelteKit's `resolve(event)` awaits the entire
 * load / action / endpoint chain, so wrapping it in `runWithOrg` means every
 * `+layout.server.ts`, `+page.server.ts`, `+server.ts` and every repository call
 * underneath inherits the context with no plumbing at all. That is the whole
 * reason the org is ambient rather than an argument.
 *
 * **Resolution order, and the invariant that matters:**
 *
 *   1. A hostname in `page_domains` (G4). Selects a tenant *and* the page its
 *      site root serves, which is what makes one instance able to answer for
 *      several customers' own domains.
 *   2. A hostname in `org_domains`. Selects a tenant and leaves the path alone.
 *   3. An `/o/<slug>/` prefix, for self-hosted convenience where one hostname
 *      serves several orgs. I3e decides whether this stays.
 *   4. The default org. Every single-tenant install lands here, which is what
 *      makes this whole change invisible to them.
 *
 * **THE INVARIANT. The API key wins over the host, and getting it backwards is a
 * cross-tenant data leak.** For public traffic the hostname discriminates the
 * tenant; for API traffic it does not - the key does. A request carrying a valid
 * key for org A, arriving at org B's hostname, must read org A's data.
 *
 * Mechanically that is enforced by one line: the host header is only consulted
 * `if (orgId === null)`, which is to say only when no key resolved. So a key
 * short-circuits the host lookup entirely, and with it the G4 page binding -
 * `locals.pagePath` is never set for API traffic, because on that path the
 * hostname means nothing. Inverting these two blocks, or reading `host`
 * unconditionally "to set the page", would silently reintroduce exactly the leak
 * this ordering exists to prevent.
 *
 * `apiAuthHandle` runs after this handle and re-reads the key for scope checks;
 * it never re-derives the org, so there is one decision and one place to audit.
 *
 * The key is looked up here rather than in `apiAuthHandle`, which costs one
 * extra indexed lookup per API request and buys two things worth more than it:
 * `apiAuthHandle` then runs *entirely* inside the right org - including the
 * `locals.monitor|incident|maintenance|page` pre-resolution it does by path
 * regex, which would otherwise be a cross-tenant existence oracle - and
 * upstream's `hooks.server.ts` keeps a one-line diff instead of being
 * restructured around a closure.
 *
 * Admin routes are a third case again: the org comes from the session, not the
 * host. `sessionOrgHandle` re-enters for `/manage` page loads and `requireOrg`
 * in the action pipeline re-enters for `/manage/api`. Nested `runWithOrg` is
 * fine; the inner one wins.
 *
 * Lives in `$lib/server/http/` so the fork's footprint in upstream's
 * `hooks.server.ts` stays one import plus one name in `sequence(...)`.
 */

const BASE = (process.env.KENER_BASE_PATH || "").replace(/\/+$/, "");

/**
 * Hostname to org id.
 *
 * Cached because it is read on every public request and changes only when an
 * operator adds a domain. Sixty seconds is short enough that adding a domain
 * feels immediate and long enough that a status page under load is not issuing a
 * lookup per request. Invalidated explicitly when `org_domains` is written.
 */
const HOST_TTL_MS = 60_000;

/**
 * What a hostname resolves to.
 *
 * `pagePath` is present only for a G4 per-page domain: an `org_domains` host
 * selects a tenant and leaves the path alone, while a `page_domains` host also
 * says which page the site root serves.
 */
interface HostRoute {
  orgId: number;
  pageId?: number;
  pagePath?: string;
}

let hostCache: { at: number; byHost: Map<string, HostRoute> } | null = null;

export function invalidateOrgDomainCache(): void {
  hostCache = null;
}

async function routeForHost(host: string): Promise<HostRoute | null> {
  const now = Date.now();
  if (!hostCache || now - hostCache.at > HOST_TTL_MS) {
    // Both tables are how the org is *found*, so neither can itself be scoped by
    // one. That is the definition of a system read.
    const [orgDomains, pageDomains] = await Promise.all([
      runAcrossOrgs(() => db.getActiveOrgDomains()),
      db.getActivePageDomains(),
    ]);

    const byHost = new Map<string, HostRoute>();
    // Org domains first, then page domains, so that **`page_domains` wins**.
    // `hostname` is UNIQUE within each table but the constraint cannot span
    // them, so a hostname in both is a configuration mistake. Resolving it the
    // same way every time is what keeps that mistake boring: the more specific
    // binding is the one an operator most recently meant.
    for (const row of orgDomains) byHost.set(row.hostname.toLowerCase(), { orgId: row.org_id });
    for (const row of pageDomains) {
      byHost.set(row.hostname.toLowerCase(), {
        orgId: row.org_id,
        pageId: row.page_id,
        pagePath: row.page_path,
      });
    }

    // Cached whether or not anything was found, so an instance with no custom
    // domains at all - every single-site install - does one query a minute
    // rather than one per request. A host that matches nothing is a miss
    // against a populated map, which is the negative cache.
    hostCache = { at: now, byHost };
  }
  return hostCache.byHost.get(host.toLowerCase()) ?? null;
}

/** The org whose `org_domains` or `page_domains` hold `host` (port stripped), or null. */
export async function orgIdForHost(host: string): Promise<number | null> {
  return (await routeForHost(host.replace(/:\d+$/, "")))?.orgId ?? null;
}

export const orgResolveHandle: Handle = async ({ event, resolve }) => {
  let pathname = event.url.pathname;
  if (BASE && pathname.startsWith(BASE)) pathname = pathname.slice(BASE.length) || "/";

  let orgId: number | null = null;

  // 1. The API key's org, which beats everything else.
  const authHeader = event.request.headers.get("authorization");
  if (authHeader) {
    const parts = authHeader.split(" ");
    if (parts.length === 2 && parts[0].toLowerCase() === "bearer") {
      const principal = await AuthenticateAPIKey(parts[1]);
      // A key with no org predates tenancy and belongs to the default org.
      if (principal) orgId = principal.orgId ?? DEFAULT_ORG_ID;
    }
  }

  // G4. A hostname bound to a page also decides which page the site root
  // serves. **Only for host-derived traffic**: see the invariant below.
  const host = orgId === null ? event.request.headers.get("host") : null;
  if (host) {
    // Port stripped: a host header is `example.com:3000` behind a proxy that
    // does not rewrite it, and the stored domain never carries a port.
    const route = await routeForHost(host.replace(/:\d+$/, ""));
    if (route) {
      orgId = route.orgId;
      if (route.pagePath !== undefined) {
        event.locals.pageId = route.pageId;
        event.locals.pagePath = route.pagePath;
      }
    }
  }

  // 3. An `/o/<slug>/` prefix. `reroute` has already stripped it for routing;
  //    this reads the untouched URL, which is what `event.url` still is.
  const slug = orgSlugOf(pathname);
  let pathPrefix = "";
  if (slug) {
    const org = await runAcrossOrgs(() => db.getOrgBySlug(slug));
    // The prefix is kept even when the slug matches nothing, so a typo shows the
    // default org's content under the URL that was asked for rather than
    // silently rewriting every link on the page to drop the prefix.
    pathPrefix = orgPrefixOf(pathname);
    if (orgId === null && org && org.status === "ACTIVE") orgId = org.id;
  }

  return runWithOrg(orgId ?? DEFAULT_ORG_ID, async () => await resolve(event), pathPrefix);
};

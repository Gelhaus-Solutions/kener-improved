import type { Handle, RequestEvent } from "@sveltejs/kit";
import { RunAsReader, CurrentReaderAccess, type ReaderSources } from "$lib/server/access/readerAccess";
import { CanSeeHiddenMonitors, GetLoggedInSession } from "$lib/server/controllers/userController";
import { ResolvePublicMonitor } from "$lib/server/controllers/publicMonitorResolver";

/**
 * KENER-63. Private status pages, enforced for every public route.
 *
 * Every non-API request runs as a reader (see `access/readerAccess.ts`), so the
 * badges, embeds, feeds and dashboard APIs below can ask what this reader may
 * read. On top of that, a route that *is* a page or a monitor is decided here,
 * before its load runs:
 *
 * - a page closed to the reader: its feeds answer 401 here; its HTML routes
 *   throw a 401 from their load, and if one ever does not, the response is
 *   replaced with a bare 401 rather than sent. A client-side navigation's data
 *   request carries that 401 inside a 200, and passes only when it does;
 * - a monitor only on closed pages: 401 for its badge, embed, page and feed;
 * - every non-public page answers with `X-Robots-Tag: noindex` and is never
 *   stored by a shared cache, even for a reader who may open it.
 */

export type ReaderTarget =
  | { kind: "page"; pagePath: string; feed: boolean }
  | { kind: "monitor"; name: string; feed: boolean }
  | null;

const HOME_PAGE_ROUTES = new Set(["/(kener)", "/(kener)/history", "/(kener)/events/[MMMM]-[YYYY]"]);
const HOME_FEED_ROUTES = new Set(["/(kener)/rss.xml", "/(kener)/maintenances.ics"]);
const PAGE_ROUTE_PREFIX = "/(kener)/[page_path]";

/** What a public route exposes: one page (by path), one monitor (by URL name), or neither. */
export function ReaderTargetFor(
  routeId: string | null,
  params: Partial<Record<string, string>>,
  boundPagePath: string | undefined,
): ReaderTarget {
  if (!routeId) return null;
  if (HOME_PAGE_ROUTES.has(routeId)) return { kind: "page", pagePath: boundPagePath ?? "", feed: false };
  if (HOME_FEED_ROUTES.has(routeId)) return { kind: "page", pagePath: boundPagePath ?? "", feed: true };
  if (routeId === PAGE_ROUTE_PREFIX || routeId.startsWith(`${PAGE_ROUTE_PREFIX}/`)) {
    const feed = routeId.endsWith("/rss.xml") || routeId.endsWith("/maintenances.ics");
    return { kind: "page", pagePath: params.page_path ?? "", feed };
  }
  if (routeId.startsWith("/(kener)/badge/[tag]/")) {
    return params.tag && params.tag !== "_" ? { kind: "monitor", name: params.tag, feed: true } : null;
  }
  if (routeId === "/(kener)/monitors/[monitor_tag]") {
    return { kind: "monitor", name: params.monitor_tag ?? "", feed: false };
  }
  if (routeId === "/(kener)/monitors/[monitor_tag]/rss.xml") {
    return { kind: "monitor", name: params.monitor_tag ?? "", feed: true };
  }
  if (routeId.startsWith("/(embed)/embed/monitor-[tag]") || routeId.startsWith("/(embed)/embed/latency-[tag]")) {
    return { kind: "monitor", name: params.tag ?? "", feed: true };
  }
  return null;
}

function clientAddress(event: RequestEvent): string | null {
  try {
    return event.getClientAddress();
  } catch {
    return null;
  }
}

/** Routes that never run as a page reader: the API authenticates by key. */
function runsAsReader(routeId: string | null): boolean {
  return !routeId?.startsWith("/(api)/");
}

export function ReaderSourcesFor(event: RequestEvent): ReaderSources {
  return {
    cookies: event.cookies,
    address: clientAddress(event),
    isAdmin: async () => CanSeeHiddenMonitors(await GetLoggedInSession(event.cookies)),
  };
}

function unauthorized(): Response {
  return new Response("Unauthorized", {
    status: 401,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "private, no-store",
      "x-robots-tag": "noindex",
    },
  });
}

/**
 * Whether a data request (`__data.json`) answered with the page load's 401:
 * SvelteKit sends a load's error as a node of a 200 JSON body, and the client
 * then shows the error page with its sign-in card. Anything else (data in the
 * page's node, a stream, a redirect) is not let through.
 */
async function isGateErrorData(response: Response): Promise<boolean> {
  if (response.status !== 200) return false;
  if (!response.headers.get("content-type")?.startsWith("application/json")) return false;
  try {
    const body = JSON.parse(await response.clone().text()) as { type?: string; nodes?: unknown[] };
    const leaf = body.type === "data" && Array.isArray(body.nodes) ? body.nodes[body.nodes.length - 1] : null;
    return (
      !!leaf &&
      typeof leaf === "object" &&
      (leaf as { type?: string }).type === "error" &&
      (leaf as { status?: number }).status === 401
    );
  } catch {
    return false;
  }
}

/** The gated route's own answer when it is the 401, otherwise a bare 401. */
async function gatedResponse(event: RequestEvent, response: Response): Promise<Response> {
  if (response.status === 401) return markPrivate(response);
  if (event.isDataRequest && (await isGateErrorData(response))) return markPrivate(response);
  return unauthorized();
}

function markPrivate(response: Response): Response {
  try {
    response.headers.set("x-robots-tag", "noindex, nofollow");
    response.headers.set("cache-control", "private, no-store");
    return response;
  } catch {
    // Immutable headers (a proxied response): copy it.
    const copy = new Response(response.body, response);
    copy.headers.set("x-robots-tag", "noindex, nofollow");
    copy.headers.set("cache-control", "private, no-store");
    return copy;
  }
}

export const readerAccessHandle: Handle = async ({ event, resolve }) => {
  if (!runsAsReader(event.route.id)) return resolve(event);

  return RunAsReader(ReaderSourcesFor(event), async () => {
    const target = ReaderTargetFor(event.route.id, event.params, event.locals.pagePath);
    if (!target) return resolve(event);

    const access = await CurrentReaderAccess();
    if (!access.gated) return resolve(event);

    if (target.kind === "monitor") {
      const monitor = await ResolvePublicMonitor(target.name);
      if (monitor && access.restrictedTags.has(monitor.tag)) {
        if (target.feed) return unauthorized();
        event.locals.readerGate = { via: "viewer", pagePath: null, pageTitle: null };
        return gatedResponse(event, await resolve(event));
      }
      return resolve(event);
    }

    const gate = access.gatedPagesByPath.get(target.pagePath);
    if (!gate) return resolve(event);
    if (gate.decision.open) return markPrivate(await resolve(event));
    if (target.feed) return unauthorized();

    event.locals.readerGate = {
      via: gate.decision.via,
      pagePath: gate.page.page_path,
      pageTitle: gate.page.page_title,
    };
    return gatedResponse(event, await resolve(event));
  });
};

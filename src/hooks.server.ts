import { json, type Handle, type RequestEvent } from "@sveltejs/kit";
import { sequence } from "@sveltejs/kit/hooks";
import { requestIdHandle } from "$lib/server/http/requestId";
import { adminAllowlistHandle } from "$lib/server/http/adminAllowlist";
import { standbyHandle } from "$lib/server/http/standby";
import { manageRedirectHandle } from "$lib/server/http/manageRedirects";
import { orgResolveHandle } from "$lib/server/http/orgResolve";
import { isForbiddenCrossSiteForm } from "$lib/server/http/csrf";
import { sessionOrgHandle } from "$lib/server/http/sessionOrg";
import { eventContextHandle } from "$lib/server/http/eventContext";
import { auditApiKeyAuthFailure, auditApiKeyScopeDenied } from "$lib/server/audit/events";
import { AuthenticateAPIKey, ApiKeyHasScope, TouchAPIKey } from "$lib/server/controllers/apiController";
import { requiredScopeForRoute } from "$lib/server/api/routeScopes";
import { ResolvePublicMonitorTag } from "$lib/server/controllers/publicMonitorResolver";
import db from "$lib/server/db/db";
import type { UnauthorizedResponse, ForbiddenResponse, NotFoundResponse } from "$lib/types/api";
import { GetMonitorsParsed } from "$lib/server/controllers/monitorsController";
import GC from "$lib/global-constants";
import { InstallEnvProxy } from "$lib/server/proxy";
import { parseId } from "$lib/server/tool";

// Dev runs the SvelteKit server and the scheduler as separate processes; each installs once.
InstallEnvProxy();

const API_ROUTE_GROUP = "/(api)/";
const API_PATH_PREFIX = "/api/";

// SvelteKit matches routes on the percent-decoded path, so "/%61pi/v4/monitors" reaches an API route
// while event.url.pathname still reads "/%61pi/...". The raw path decides only when no route matched.
function isApiRequest(event: RequestEvent): boolean {
  return event.route.id?.startsWith(API_ROUTE_GROUP) ?? event.url.pathname.startsWith(API_PATH_PREFIX);
}

function extractBearerToken(authHeader: string | null): string | null {
  if (!authHeader) return null;
  const parts = authHeader.split(" ");
  if (parts.length === 2 && parts[0].toLowerCase() === "bearer") {
    return parts[1];
  }
  return null;
}

function unauthorized(message: string): Response {
  const body: UnauthorizedResponse = { error: { code: "UNAUTHORIZED", message } };
  return json(body, { status: 401 });
}

function notFound(message: string): Response {
  const body: NotFoundResponse = { error: { code: "NOT_FOUND", message } };
  return json(body, { status: 404 });
}

<<<<<<< HEAD
/**
 * The CSRF origin check, made custom-domain aware (G4).
 *
 * **This is the only origin check the app runs.** SvelteKit's built-in one is
 * off, and has been since `csrf.trustedOrigins: ["*"]` was set in
 * `svelte.config.js` - SvelteKit expands that wildcard at build time rather than
 * matching it per request. SvelteKit compares `Origin` against
 * `url.origin`, and under `adapter-node` `url.origin` is pinned by the `ORIGIN`
 * environment variable to one hostname for the whole process. That is right for
 * a single-domain install and wrong here: a tenant reaching its own
 * `org_domains` or `page_domains` hostname sends `Origin: https://status.acme.com`
 * while `url.origin` still reads the main domain, so **every form POST on a
 * custom domain was refused, sign-in included**. `csrf.trustedOrigins` could not
 * fix it either - it is an exact-match list fixed when the app is built, and
 * custom domains are rows an operator adds at runtime.
 *
 * So the comparison is against the host the request actually arrived on. That is
 * the same `Host` header `orgResolveHandle` already trusts to decide *which
 * tenant's data to serve*, so relying on it here asks less of it than the
 * request already does a few handlers later.
 *
 * **The check is no weaker than the one it replaces.** A cross-site POST from
 * `evil.com` carries `Origin: https://evil.com` and a `Host` of whichever Kener
 * hostname it is aimed at, so the two still disagree and it is still refused. A
 * A missing or opaque `Origin` is refused too. The comment this replaces claimed
 * such requests were allowed; since this handler is the only check, "allowed"
 * meant genuinely allowed, and refusing them is a deliberate tightening.
 *
 * The port comes off both sides before comparing, because a proxy terminating TLS
 * commonly forwards `Host: example.com:3000` while the browser's `Origin` carries
 * no port at all. `orgResolveHandle` strips it for the same reason.
 */
const csrfHandle: Handle = async ({ event, resolve }) => {
  const { request } = event;

  const forbidden = isForbiddenCrossSiteForm({
    method: request.method,
    contentType: request.headers.get("content-type"),
    origin: request.headers.get("origin"),
    // `event.url.host` only as a fallback: HTTP/1.1 requires a Host header and
    // Node synthesises one from `:authority` on HTTP/2, so a request with none
    // is the case that should not arise rather than one that is supported.
    host: request.headers.get("host") ?? event.url.host,
  });

  if (forbidden) {
    return new Response(`Cross-site ${request.method} form submissions are forbidden`, { status: 403 });
=======
// Content types that indicate a form submission (mirrors SvelteKit's internal CSRF check scope)
const FORM_CONTENT_TYPES = ["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"];

function isFormContentType(request: Request): boolean {
  const type = request.headers.get("content-type")?.split(";", 1)[0].trim()?.toLowerCase() ?? "";
  return FORM_CONTENT_TYPES.includes(type);
}

// CSRF_TRUSTED_ORIGINS works as SvelteKit's trustedOrigins does: a comma-separated list of full origins,
// matched by scheme, host and port. An entry that is not a URL trusts nothing.
function isTrustedOrigin(origin: string): boolean {
  return (process.env.CSRF_TRUSTED_ORIGINS ?? "")
    .split(",")
    .some((entry) => URL.canParse(entry) && new URL(entry).origin === origin);
}

// Custom CSRF handler: validates Origin when present, allows requests when absent.
// When Origin is absent (e.g. Referrer-Policy: no-referrer), security relies on
// SameSite=Lax cookies which prevent cross-site POST from carrying auth cookies.
const csrfHandle: Handle = async ({ event, resolve }) => {
  const { request } = event;

  if (
    isFormContentType(request) &&
    (request.method === "POST" || request.method === "PUT" || request.method === "PATCH" || request.method === "DELETE")
  ) {
    const requestOrigin = request.headers.get("origin");
    if (requestOrigin && requestOrigin !== "null") {
      const requestHost = new URL(requestOrigin).host;
      const expectedHost = event.url.host;
      if (requestHost !== expectedHost && !isTrustedOrigin(requestOrigin)) {
        // Any site can trigger this message, so it must not tell the operator to trust the sender
        return new Response(
          `Cross-site ${request.method} form submissions are forbidden. ` +
            `If ${requestOrigin} is an address of this Kener instance, add it to CSRF_TRUSTED_ORIGINS.`,
          { status: 403 },
        );
      }
    }
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
  }

  return resolve(event);
};

const apiAuthHandle: Handle = async ({ event, resolve }) => {
  const { pathname } = event.url;

  // Decided from the matched route, not the raw path (upstream #903): SvelteKit
  // matches on the decoded path, so "/%61pi/v4/monitors" reached an API route
  // while `pathname` did not start with "/api/".
  if (isApiRequest(event)) {
    const token = extractBearerToken(event.request.headers.get("authorization"));

    if (!token) {
      auditApiKeyAuthFailure(event, "missing_bearer_token", pathname);
      return unauthorized("Missing or invalid authorization header");
    }

    const principal = await AuthenticateAPIKey(token);
    if (!principal) {
      // The key itself is never recorded, not even truncated: a prefix is
      // enough to confirm a guess against the log if the log is ever read by
      // someone it should not be.
      auditApiKeyAuthFailure(event, "invalid_api_key", pathname);
      return unauthorized("Invalid API key");
    }

    // Everything below this line runs as an identified caller. The order of the
    // four steps that follow is the security-relevant part of this handler, and
    // it changed deliberately in A10:
    //
    //   1. establish the key's org context,
    //   2. reject a path that matches no route,
    //   3. check the key's scope,
    //   4. only then pre-resolve the entities named in the path.
    //
    // It used to pre-resolve first, and that is an existence oracle. A key with
    // no monitor scope could tell a real monitor tag from a fake one by whether
    // it got a 404 or a 200, and once P4 makes keys org-scoped the same lookup
    // would answer "does org B have a monitor called X" for a key belonging to
    // org A. Resolving *after* the scope check means a key that may not read
    // monitors gets an identical 403 either way.
    event.locals.apiKey = principal;

    // P4: enter the org this key belongs to, so every query below (and every
    // query in the route handler) is scoped to it. `principal.orgId` is already
    // carried for that purpose and is NULL on every key today, meaning the
    // single implicit org. This is the chokepoint the tenancy work fills in;
    // it sits here, above the pre-resolution, for the reason spelled out above.

    // Record the use before deciding whether the request is allowed. "Last used"
    // means "last presented a valid secret", which is the question being asked
    // when somebody is working out whether a key is still live or which key a
    // misbehaving integration holds. Throttled to one write a minute per key.
    await TouchAPIKey(principal, event.getClientAddress?.() ?? null);

    // API consumers must always get JSON; without this, an /api/ path with no
    // matching route falls through to SvelteKit's HTML error page
    if (event.route.id === null) return notFound(`No API route matches '${event.url.pathname}'`);

    // The scope check. `requiredScopeForRoute` returns undefined for a route or
    // method it does not know, and that is a denial rather than a pass: an
    // unmapped route is one nobody has decided is safe. Keys holding `*` skip
    // the map entirely, which is what keeps every key minted before scoping
    // existed working exactly as it did.
    const required = requiredScopeForRoute(event.route.id, event.request.method);
    if (!required || !ApiKeyHasScope(principal, required)) {
      const errorResponse: ForbiddenResponse = {
        error: {
          code: "FORBIDDEN",
          message: required
            ? `This API key does not have the '${required}' scope`
            : "This API key is not permitted to use this endpoint",
        },
      };
      auditApiKeyScopeDenied(event, principal, required, pathname, event.request.method);
      return json(errorResponse, { status: 403 });
    }

    const { monitor_tag, incident_id, maintenance_id, page_path } = event.params;

    if (monitor_tag !== undefined) {
      // I3e: the URL segment is a *slug*, resolved within the org the key
      // established a moment ago. For the default org slug and tag are the same
      // string, so every existing API URL is unaffected.
      const resolvedTag = (await ResolvePublicMonitorTag(monitor_tag)) ?? monitor_tag;
      const [monitor] = await GetMonitorsParsed({ tag: resolvedTag });
      if (!monitor) return notFound(`Monitor with tag '${monitor_tag}' not found`);
      // Store monitor in locals for use in endpoints
      event.locals.monitor = monitor;
    }

    if (incident_id !== undefined) {
      const id = parseId(incident_id);
      const incident = id === undefined ? undefined : await db.getIncidentById(id);
      if (!incident) return notFound(`Incident with id '${incident_id}' not found`);
      event.locals.incident = incident;
    }

    if (maintenance_id !== undefined) {
      const id = parseId(maintenance_id);
      const maintenance = id === undefined ? undefined : await db.getMaintenanceById(id);
      if (!maintenance) return notFound(`Maintenance with id '${maintenance_id}' not found`);
      event.locals.maintenance = maintenance;
    }

    if (page_path !== undefined) {
      // The home page has an empty page_path, unreachable as a URL segment;
      // the ~home token addresses it instead
      const page = await db.getPageByPath(page_path === GC.HOME_PAGE_TOKEN ? "" : page_path);
      if (!page) return notFound(`Page with path '${page_path}' not found`);
      event.locals.page = page;
    }
  }

  const response = await resolve(event);
  response.headers.delete("Link");
  return response;
};

// A signed-in response can include hidden monitors, so a shared cache (CDN) must not store it.
const privateCacheHandle: Handle = async ({ event, resolve }) => {
  const response = await resolve(event);
  if (event.cookies.get("kener-user") && !response.headers.has("cache-control")) {
    response.headers.set("cache-control", "private");
  }
  return response;
};

// `orgResolveHandle` runs before `apiAuthHandle` and after the cheap ones: it
// establishes the host-derived org for the whole request, and `apiAuthHandle`
// then overrides it with the API key's org. That precedence is load-bearing -
// see the invariant written out in orgResolve.ts.
//
// `sessionOrgHandle` sits between them and applies to `/manage` only, where the
// org comes from the signed-in session rather than the hostname. See
// sessionOrg.ts.
export const handle = sequence(
  requestIdHandle,
  adminAllowlistHandle,
  standbyHandle,
  manageRedirectHandle,
  csrfHandle,
  privateCacheHandle,
  orgResolveHandle,
  sessionOrgHandle,
  apiAuthHandle,
  eventContextHandle,
);

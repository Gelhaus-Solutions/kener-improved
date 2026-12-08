import db from "$lib/server/db/db";
import { runAcrossOrgs, currentOrgIdOrDefault, currentOrgPathPrefix, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";

/**
 * The OIDC redirect URI, per organisation: what the sign-in sends and what the
 * settings screen tells an operator to register, built in one place so the two
 * cannot differ.
 *
 * **Not `url.origin`.** `adapter-node` pins that to `ORIGIN`, one hostname for
 * the whole process. An org signing in on its own hostname would be sent back to
 * the main one, where the state cookies do not exist and another org's provider
 * answers.
 *
 * Only a hostname bound to the org replaces `ORIGIN`'s, never whatever `Host`
 * happens to say, so a single-site install behind a proxy that rewrites the
 * header keeps the URL it has registered. Scheme and port stay `ORIGIN`'s.
 */

const CALLBACK_PATH = "/account/oidc/callback";

/** Hostname to the org it routes to, with `page_domains` winning as in `orgResolve`. */
async function hostOwners(): Promise<Map<string, number>> {
  const [orgDomains, pageDomains] = await Promise.all([
    runAcrossOrgs(() => db.getActiveOrgDomains()),
    db.getActivePageDomains(),
  ]);
  return new Map([...orgDomains, ...pageDomains].map((row) => [row.hostname.toLowerCase(), row.org_id]));
}

function callbackUrl(origin: string, hostname: string | null, orgPrefix: string): string {
  const url = new URL(origin);
  if (hostname) url.hostname = hostname;
  const basePath = (process.env.KENER_BASE_PATH || "").replace(/\/+$/, "");
  return `${url.origin}${basePath}${orgPrefix}${CALLBACK_PATH}`;
}

/** The redirect URI for a sign-in arriving on this request, in the request's org. */
export async function OidcCallbackUrlForRequest(url: URL, requestHost: string | null): Promise<string> {
  const orgId = currentOrgIdOrDefault();
  const hostname = (requestHost ?? "").replace(/:\d+$/, "").toLowerCase();

  if (hostname && (await hostOwners()).get(hostname) === orgId) return callbackUrl(url.origin, hostname, "");

  // No hostname of its own on this request: a non-default org was reached through
  // `/o/<slug>`, and the provider has to send the browser back under it.
  return callbackUrl(url.origin, null, orgId === DEFAULT_ORG_ID ? "" : currentOrgPathPrefix());
}

/** Every redirect URI an org's sign-in can send, for its provider's allow list. */
export async function OidcCallbackUrls(orgId: number, origin: string): Promise<string[]> {
  const owners = await hostOwners();
  const urls = [...owners].filter(([, owner]) => owner === orgId).map(([host]) => callbackUrl(origin, host, ""));

  // `ORIGIN` reaches an org only while no other org claims its hostname: the
  // default org at the root, every other one under `/o/<slug>`, whether or not it
  // has a hostname of its own.
  const mainOwner = owners.get(new URL(origin).hostname);
  if (orgId === DEFAULT_ORG_ID) {
    if (mainOwner === undefined || mainOwner === orgId) urls.unshift(callbackUrl(origin, null, ""));
  } else if (mainOwner === undefined) {
    const org = await runAcrossOrgs(() => db.getOrgById(orgId));
    if (org) urls.push(callbackUrl(origin, null, `/o/${org.slug}`));
  }

  return [...new Set(urls)];
}

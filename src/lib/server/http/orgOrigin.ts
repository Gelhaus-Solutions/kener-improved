// The origin an absolute URL handed to a third party must carry, for the org
// this request belongs to.
//
// **Why not `url.origin`.** Under `adapter-node` it is pinned by `ORIGIN` to one
// hostname for the whole process (see `csrfHandle` in `hooks.server.ts`). An
// OIDC sign-in started on `status.acme.com` then asked the provider to return
// to the main domain, where another org (often with OIDC off) answered and the
// state, nonce and verifier cookies, set on `status.acme.com`, never arrived.
//
// **Why not the bare `Host` header.** It is the client's to write. A redirect
// URI built from it is checked by the provider against its registered list, but
// Kener should not rely on that: the host is accepted only when it is the
// instance's own (`ORIGIN`) or a domain of the org this request resolved to.
// Everything else is refused, so a request can never name a host Kener does
// not serve for that org.

import { getOrgContext, DEFAULT_ORG_ID } from "../db/orgContext.js";
import { orgIdForHost } from "./orgResolve.js";
import { publicBaseUrl } from "./publicUrl.js";
import { normalizeHostname } from "./hostname.js";

export interface OrgOriginRequest {
  /** The `Host` header as sent. */
  host: string | null;
  /** `X-Forwarded-Proto`, set by the proxy that terminated TLS. */
  forwardedProto: string | null;
  /** `event.url`; only its hostname is read, and only when `ORIGIN` is unset. */
  url: URL;
}

/** The instance's own hostname: `ORIGIN`'s, or the request URL's where no `ORIGIN` is set (dev). */
function instanceHostname(url: URL): string | null {
  const origin = process.env.ORIGIN;
  if (origin) {
    try {
      return new URL(origin).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  return url.hostname.toLowerCase();
}

/**
 * `https://<host>` for the host this request arrived on, or null when that host
 * is neither the instance's own nor one of the current org's domains.
 */
export async function orgRequestOrigin(req: OrgOriginRequest): Promise<string | null> {
  const rawHost = (req.host ?? "").trim();
  const hostname = normalizeHostname(rawHost);
  if (!hostname) return null;

  const orgId = getOrgContext()?.orgId ?? DEFAULT_ORG_ID;
  const accepted = hostname === instanceHostname(req.url) || (await orgIdForHost(hostname)) === orgId;
  if (!accepted) return null;

  return publicBaseUrl({ requestHost: rawHost, forwardedProto: req.forwardedProto, siteURL: process.env.ORIGIN });
}

/** `orgRequestOrigin` for a SvelteKit request event. */
export function orgRequestOriginOf(event: { request: Request; url: URL }): Promise<string | null> {
  return orgRequestOrigin({
    host: event.request.headers.get("host"),
    forwardedProto: event.request.headers.get("x-forwarded-proto"),
    url: event.url,
  });
}

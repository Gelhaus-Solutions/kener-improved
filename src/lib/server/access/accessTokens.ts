import jwt from "jsonwebtoken";

/**
 * KENER-63. The two cookies a private-page reader carries, neither of them the
 * admin's `kener-user`:
 *
 * - `kener-page-<id>`: a page password was entered for page `<id>`. Carries the
 *   page's access epoch, so changing the password ends it.
 * - `kener-viewer`: a viewer is signed in. Only names the session row, which is
 *   the authority, as with admin sessions.
 *
 * Every token signed with `KENER_SECRET_KEY` names its `typ`, and each reader
 * here refuses any other: a session cookie must not pass as a page grant, and
 * neither may pass as the other.
 */

export const VIEWER_COOKIE = "kener-viewer";
export const PAGE_GRANT_COOKIE_PREFIX = "kener-page-";

const DUMMY_SECRET = "kener-dummy-secret";

function secret(): string {
  return process.env.KENER_SECRET_KEY || DUMMY_SECRET;
}

export interface PageGrantPayload {
  typ: "page-access";
  pid: number;
  oid: number;
  epoch: number;
}

export interface ViewerTokenPayload {
  typ: "viewer-session";
  sid: string;
  vid: number;
  oid: number;
}

export function PageGrantCookieName(pageId: number): string {
  return `${PAGE_GRANT_COOKIE_PREFIX}${pageId}`;
}

export function SignPageGrant(payload: Omit<PageGrantPayload, "typ">, expiresInSeconds: number): string {
  return jwt.sign({ typ: "page-access", ...payload }, secret(), {
    expiresIn: Math.max(1, Math.floor(expiresInSeconds)),
  });
}

export function ReadPageGrant(raw: string): PageGrantPayload | null {
  try {
    const decoded = jwt.verify(raw, secret());
    if (typeof decoded === "string") return null;
    const p = decoded as Partial<PageGrantPayload>;
    if (p.typ !== "page-access") return null;
    if (typeof p.pid !== "number" || typeof p.oid !== "number" || typeof p.epoch !== "number") return null;
    return { typ: "page-access", pid: p.pid, oid: p.oid, epoch: p.epoch };
  } catch {
    return null;
  }
}

export function SignViewerToken(payload: Omit<ViewerTokenPayload, "typ">, expiresInSeconds: number): string {
  return jwt.sign({ typ: "viewer-session", ...payload }, secret(), {
    expiresIn: Math.max(1, Math.floor(expiresInSeconds)),
  });
}

export function ReadViewerToken(raw: string): ViewerTokenPayload | null {
  try {
    const decoded = jwt.verify(raw, secret());
    if (typeof decoded === "string") return null;
    const p = decoded as Partial<ViewerTokenPayload>;
    if (p.typ !== "viewer-session") return null;
    if (typeof p.sid !== "string" || typeof p.vid !== "number" || typeof p.oid !== "number") return null;
    return { typ: "viewer-session", sid: p.sid, vid: p.vid, oid: p.oid };
  } catch {
    return null;
  }
}

/**
 * The page grants among a request's cookies, for the org the request is in.
 * A grant minted at another org's hostname is ignored rather than trusted.
 */
export function PageGrantsFromCookies(cookies: { name: string; value: string }[], orgId: number): Map<number, number> {
  const grants = new Map<number, number>();
  for (const { name, value } of cookies) {
    if (!name.startsWith(PAGE_GRANT_COOKIE_PREFIX)) continue;
    const grant = ReadPageGrant(value);
    if (!grant || grant.oid !== orgId) continue;
    if (name !== PageGrantCookieName(grant.pid)) continue;
    grants.set(grant.pid, grant.epoch);
  }
  return grants;
}

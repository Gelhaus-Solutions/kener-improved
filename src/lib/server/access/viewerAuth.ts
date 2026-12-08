import crypto from "node:crypto";
import { nanoid } from "nanoid";
import db from "../db/db.js";
import { currentOrgIdOrDefault } from "../db/orgContext.js";
import { CookieConfig, VerifyPassword } from "../controllers/commonController.js";
import { checkInboundRateLimit } from "../inbound/rateLimit.js";
import { ValidateEmail } from "../tool.js";
import sendEmail from "../notification/email_notification.js";
import { IsEmailSetup } from "../controllers/emailController.js";
import { PageVisibilityOf, PasswordIsLive } from "./pageAccess.js";
import { PageGrantCookieName, SignPageGrant, SignViewerToken, VIEWER_COOKIE } from "./accessTokens.js";

/**
 * KENER-63. The two ways into a private page that are not an admin session:
 * the page password, and a viewer's emailed one-time code.
 *
 * Both answer the same way whether or not the page, the viewer or the grant
 * exists, so neither form tells a stranger which addresses or pages are real.
 */

/** A password grant lasts this long, or until the password expires or changes. */
export const PAGE_GRANT_TTL_SECONDS = 30 * 24 * 60 * 60;
/** A viewer session lasts this long without signing in again. */
export const VIEWER_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
export const VIEWER_CODE_TTL_SECONDS = 10 * 60;
/** Holds the address between the two sign-in steps. Not a credential. */
export const PENDING_EMAIL_COOKIE = "kener-viewer-pending";
export const VIEWER_CODE_MAX_ATTEMPTS = 5;
/** Password tries per page and address, and code requests per address, per window. */
export const UNLOCK_ATTEMPTS_PER_WINDOW = 10;
export const UNLOCK_WINDOW_SECONDS = 15 * 60;

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function secret(): string {
  return process.env.KENER_SECRET_KEY || "kener-dummy-secret";
}

export function HashViewerCode(viewerId: number, code: string): string {
  return crypto.createHmac("sha256", secret()).update(`viewer-code:${viewerId}:${code}`).digest("hex");
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export interface CookieToSet {
  name: string;
  value: string;
  maxAge: number;
}

export type UnlockResult = { ok: true; cookie: CookieToSet } | { ok: false; reason: "wrong" | "throttled" };

// A bcrypt hash nothing matches, so a page without a password costs the same compare.
const DUMMY_HASH = "$2b$10$" + "0".repeat(53);

/** Checks the page password and, when it opens the page, the grant cookie to set. */
export async function UnlockPage(pagePath: string, password: string, address: string | null): Promise<UnlockResult> {
  const page = await db.getPageByPath(pagePath);
  const verdict = await checkInboundRateLimit(
    `page-unlock:${page?.id ?? "none"}:${address ?? "unknown"}`,
    now(),
    UNLOCK_ATTEMPTS_PER_WINDOW,
    UNLOCK_WINDOW_SECONDS,
  );
  if (!verdict.allowed) return { ok: false, reason: "throttled" };

  const at = now();
  const hash = page ? await db.getPageAccessSecret(page.id) : null;
  const usable =
    !!page &&
    PageVisibilityOf(page.visibility) === "PASSWORD" &&
    PasswordIsLive(
      {
        id: page.id,
        visibility: page.visibility ?? null,
        has_access_password: !!hash,
        access_password_expires_at:
          page.access_password_expires_at === null || page.access_password_expires_at === undefined
            ? null
            : Number(page.access_password_expires_at),
        access_epoch: Number(page.access_epoch ?? 0),
        access_cidrs: null,
      },
      at,
    );
  const matches = await VerifyPassword(password.slice(0, 256), (usable && hash) || DUMMY_HASH);
  if (!page || !usable || !matches) return { ok: false, reason: "wrong" };

  const expiresAt =
    page.access_password_expires_at === null || page.access_password_expires_at === undefined
      ? at + PAGE_GRANT_TTL_SECONDS
      : Math.min(at + PAGE_GRANT_TTL_SECONDS, Number(page.access_password_expires_at));
  const ttl = expiresAt - at;
  return {
    ok: true,
    cookie: {
      name: PageGrantCookieName(page.id),
      value: SignPageGrant({ pid: page.id, oid: currentOrgIdOrDefault(), epoch: Number(page.access_epoch ?? 0) }, ttl),
      maxAge: ttl,
    },
  };
}

export function NormaliseViewerEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Emails a one-time code to an active viewer who holds at least one page.
 * Returns nothing a caller could tell apart: the form says the same thing
 * whether or not the address belongs to a viewer.
 */
export async function RequestViewerCode(rawEmail: string, address: string | null): Promise<{ throttled: boolean }> {
  const email = NormaliseViewerEmail(rawEmail);
  const verdict = await checkInboundRateLimit(
    `viewer-code:${address ?? "unknown"}`,
    now(),
    UNLOCK_ATTEMPTS_PER_WINDOW,
    UNLOCK_WINDOW_SECONDS,
  );
  if (!verdict.allowed) return { throttled: true };
  if (!ValidateEmail(email)) return { throttled: false };

  const viewer = await db.getViewerByEmail(email);
  if (!viewer || viewer.status !== "ACTIVE") return { throttled: false };
  if ((await db.getViewerPageIds(viewer.id)).length === 0) return { throttled: false };

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  await db.setViewerLoginCode(viewer.id, HashViewerCode(viewer.id, code), now() + VIEWER_CODE_TTL_SECONDS);

  if (!IsEmailSetup()) {
    console.error("Viewer sign-in: no email provider is configured, so the code was not sent");
    return { throttled: false };
  }
  try {
    const site = await db.getSiteDataByKey("siteName");
    const siteName = (site?.value as string) || "Status";
    await sendEmail(
      "<p>Your sign-in code for {{site_name}}: <strong>{{email_code}}</strong></p><p>It expires in 10 minutes.</p>",
      "Your sign-in code for {{site_name}}",
      { site_name: siteName, email_code: code },
      [email],
      undefined,
      "Your sign-in code for {{site_name}}: {{email_code}}\nIt expires in 10 minutes.",
    );
  } catch (error) {
    console.error("Viewer sign-in: the code email failed:", error);
  }
  return { throttled: false };
}

export type VerifyCodeResult = { ok: true; cookie: CookieToSet } | { ok: false };

/** Checks the code and, when it is right, opens a viewer session. */
export async function VerifyViewerCode(
  rawEmail: string,
  rawCode: string,
  meta: { ip: string | null; userAgent: string | null },
): Promise<VerifyCodeResult> {
  const email = NormaliseViewerEmail(rawEmail);
  const code = rawCode.replace(/\s+/g, "");
  const viewer = await db.getViewerByEmail(email);
  const at = now();
  if (
    !viewer ||
    viewer.status !== "ACTIVE" ||
    !viewer.login_code_hash ||
    viewer.login_code_expires_at === null ||
    viewer.login_code_expires_at <= at ||
    viewer.login_code_attempts >= VIEWER_CODE_MAX_ATTEMPTS ||
    !/^\d{6}$/.test(code)
  ) {
    if (viewer) await db.countViewerLoginAttempt(viewer.id);
    return { ok: false };
  }
  if (!sameHash(HashViewerCode(viewer.id, code), viewer.login_code_hash)) {
    await db.countViewerLoginAttempt(viewer.id);
    return { ok: false };
  }

  // Spent the moment it works.
  await db.setViewerLoginCode(viewer.id, null, null);
  const sessionId = nanoid(32);
  await db.createViewerSession({
    id: sessionId,
    viewer_id: viewer.id,
    issued_at: at,
    last_seen_at: at,
    expires_at: at + VIEWER_SESSION_TTL_SECONDS,
    epoch: viewer.session_epoch,
    ip: meta.ip,
    user_agent: meta.userAgent ? meta.userAgent.slice(0, 512) : null,
  });
  return {
    ok: true,
    cookie: {
      name: VIEWER_COOKIE,
      value: SignViewerToken(
        { sid: sessionId, vid: viewer.id, oid: currentOrgIdOrDefault() },
        VIEWER_SESSION_TTL_SECONDS,
      ),
      maxAge: VIEWER_SESSION_TTL_SECONDS,
    },
  };
}

/** Where to send the reader after a form: a path on this site, never another origin. */
export function SafeReturnPath(raw: string | null, fallback: string): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\")) return fallback;
  return raw;
}

/** Cookie attributes for the access cookies: the session cookie's, with their own lifetime. */
export function AccessCookieOptions(maxAge: number) {
  const base = CookieConfig();
  return { path: base.path, secure: base.secure, httpOnly: true, sameSite: "lax" as const, maxAge };
}

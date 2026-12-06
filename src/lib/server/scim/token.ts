import crypto from "crypto";
import db from "../db/db.js";
import { CreateHash } from "../controllers/commonController.js";
import type { ScimTokenPublic } from "../db/repositories/scim.js";

/**
 * KENER-166. The bearer token an organisation's identity provider provisions with.
 *
 * One per org, stored as its HMAC and shown once. It reaches only `/api/scim/v2`
 * and only its own org: it is not an API key, so no API key reaches SCIM and this
 * token reaches nothing else.
 */

const TOKEN_PREFIX = "kener_scim_";
/** Matches the API key's: a minute of staleness is invisible on a "last used" line. */
const TOUCH_INTERVAL_SECONDS = 60;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function generateScimToken(): string {
  return TOKEN_PREFIX + crypto.randomBytes(32).toString("hex");
}

export function hashScimToken(token: string): string {
  return CreateHash(token);
}

/** Creates or replaces the current org's token. The previous one stops working at once. */
export async function CreateScimToken(
  createdBy: number | null,
): Promise<{ token: string; status: ScimTokenPublic | null }> {
  const token = generateScimToken();
  await db.replaceScimToken({
    token_hash: hashScimToken(token),
    token_hint: token.slice(-4),
    created_by: createdBy,
    created_at: nowSeconds(),
  });
  return { token, status: (await db.getScimToken()) ?? null };
}

export async function RevokeScimToken(): Promise<boolean> {
  return (await db.deleteScimToken()) > 0;
}

export async function GetScimTokenStatus(): Promise<ScimTokenPublic | null> {
  return (await db.getScimToken()) ?? null;
}

/**
 * The org a presented token belongs to, or null.
 *
 * Found by its HMAC, then compared again in constant time: the lookup is an
 * index probe whose timing says nothing useful about a keyed hash, and the
 * second comparison keeps that true whatever the database does.
 */
export async function AuthenticateScimToken(token: string): Promise<{ id: number; orgId: number } | null> {
  if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) return null;
  const hash = hashScimToken(token);
  const record = await db.findScimTokenByHash(hash);
  if (!record) return null;
  const a = Buffer.from(record.token_hash, "utf8");
  const b = Buffer.from(hash, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { id: record.id, orgId: Number(record.org_id) };
}

/** Never throws: a "last used" line must not fail a provisioning call. */
export async function TouchScimToken(id: number): Promise<void> {
  const now = nowSeconds();
  try {
    await db.touchScimToken(id, now, now - TOUCH_INTERVAL_SECONDS);
  } catch (error) {
    console.error("scim: could not record token use:", error);
  }
}

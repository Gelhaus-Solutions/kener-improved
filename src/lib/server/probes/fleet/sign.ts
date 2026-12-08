/**
 * Request and response signing for the Cloudflare probe Worker (KENER-112).
 *
 * HMAC-SHA256 over WebCrypto only, because the same file runs in the Worker.
 * The secret is a shared key both sides hold; nothing here stores or logs it.
 *
 * A request is signed over its timestamp and body, and a response over the
 * request's signature as well, so a captured response cannot be replayed
 * against a different request. The timestamp bounds how long a captured request
 * stays usable; replaying one inside the window only re-runs read-only checks.
 */

const PREFIX = "kener-fleet-v1";
export const MAX_SKEW_SECONDS = 60;

const encoder = new TextEncoder();

function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function importKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

function requestMessage(timestamp: number, body: string): string {
  return `${PREFIX}\nrequest\n${timestamp}\n${body}`;
}

function responseMessage(timestamp: number, requestSignature: string, body: string): string {
  return `${PREFIX}\nresponse\n${timestamp}\n${requestSignature}\n${body}`;
}

async function mac(secret: string, message: string): Promise<string> {
  return toHex(await crypto.subtle.sign("HMAC", await importKey(secret, "sign"), encoder.encode(message)));
}

async function check(secret: string, message: string, signature: string): Promise<boolean> {
  const expected = fromHex(signature);
  if (!expected) return false;
  // `subtle.verify` compares in constant time.
  return crypto.subtle.verify("HMAC", await importKey(secret, "verify"), expected, encoder.encode(message));
}

export function signRequest(secret: string, timestamp: number, body: string): Promise<string> {
  return mac(secret, requestMessage(timestamp, body));
}

export type VerifyResult = { ok: true } | { ok: false; reason: "missing" | "stale" | "bad_signature" };

export async function verifyRequest(
  secret: string,
  input: { timestamp: string | null; signature: string | null; body: string; nowSeconds: number },
): Promise<VerifyResult> {
  if (!secret || !input.timestamp || !input.signature) return { ok: false, reason: "missing" };
  const timestamp = Number(input.timestamp);
  if (!Number.isInteger(timestamp)) return { ok: false, reason: "missing" };
  if (Math.abs(input.nowSeconds - timestamp) > MAX_SKEW_SECONDS) return { ok: false, reason: "stale" };
  const good = await check(secret, requestMessage(timestamp, input.body), input.signature);
  return good ? { ok: true } : { ok: false, reason: "bad_signature" };
}

export function signResponse(
  secret: string,
  timestamp: number,
  requestSignature: string,
  body: string,
): Promise<string> {
  return mac(secret, responseMessage(timestamp, requestSignature, body));
}

export async function verifyResponse(
  secret: string,
  input: { timestamp: string | null; signature: string | null; requestSignature: string; body: string },
): Promise<boolean> {
  if (!secret || !input.timestamp || !input.signature) return false;
  const timestamp = Number(input.timestamp);
  if (!Number.isInteger(timestamp)) return false;
  return check(secret, responseMessage(timestamp, input.requestSignature, input.body), input.signature);
}

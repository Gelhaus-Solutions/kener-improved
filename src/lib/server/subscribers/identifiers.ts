import { createHmac } from "node:crypto";

/**
 * A keyed hash of an identifier, for when the system needs to recognise a value
 * without keeping it: a phone number counted against a limit, an address on a
 * suppression list.
 *
 * Keyed with the instance secret, so a stolen table cannot be checked against a
 * list of known addresses, and separated by `purpose`, so a hash made for one use
 * is no use as another. The fallback matches `secretBox`: a missing secret is a
 * fatal misconfiguration everywhere else and a dev instance should behave the
 * same.
 */
export function hashIdentifier(purpose: string, value: string): string {
  const key = process.env.KENER_SECRET_KEY || "kener-dummy-secret";
  return createHmac("sha256", key).update(`${purpose}:${value.trim().toLowerCase()}`).digest("hex");
}

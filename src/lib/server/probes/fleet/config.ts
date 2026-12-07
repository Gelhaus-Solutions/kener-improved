import db from "../../db/db.js";
import { runWithOrg } from "../../db/orgContext.js";
import { open, seal, secretHint } from "../../crypto/secretBox.js";

/**
 * The fleet Worker an org talks to (KENER-112): its URL and the shared signing
 * key.
 *
 * The key is sealed rather than hashed because Kener signs every request with it
 * and so has to read it back. It has its own purpose string, so a ciphertext
 * lifted from the webhook or OIDC columns cannot be opened here.
 */
export const FLEET_SECRET_PURPOSE = "probe-fleet-secret";

export interface FleetCredentials {
  url: string;
  secret: string;
}

/** How long a read of the config is reused. Scheduling asks once per monitor per minute. */
const CACHE_TTL_MS = 15_000;

const cache = new Map<number, { at: number; value: FleetCredentials | null }>();

export function sealFleetSecret(secret: string): { secret_encrypted: string; secret_hint: string } {
  return { secret_encrypted: seal(secret, FLEET_SECRET_PURPOSE), secret_hint: secretHint(secret) };
}

/** The stored key, or null when it no longer opens (a rotated `KENER_SECRET_KEY`). */
export function openFleetSecret(secretEncrypted: string): string | null {
  return open(secretEncrypted, FLEET_SECRET_PURPOSE);
}

/** Forget what was read, so a save or delete takes effect in this process at once. */
export function clearFleetConfigCache(): void {
  cache.clear();
}

/**
 * The org's Worker, or null when none is configured or the key cannot be
 * opened. Null makes every fleet region fall back
 * to the local check, which is the safe reading of a fleet that cannot be called.
 */
export async function loadFleetCredentials(orgId: number): Promise<FleetCredentials | null> {
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  let value: FleetCredentials | null = null;
  try {
    const row = await runWithOrg(orgId, () => db.getProbeFleetConfig());
    if (row) {
      const secret = openFleetSecret(row.secret_encrypted);
      if (secret) value = { url: row.url, secret };
      else console.error(`The fleet key for org ${orgId} cannot be opened, so fleet regions are skipped`);
    }
  } catch (error) {
    console.error(`Could not read the fleet config for org ${orgId}:`, error);
    // Not cached: a read that failed says nothing about the config.
    return null;
  }
  cache.set(orgId, { at: Date.now(), value });
  return value;
}

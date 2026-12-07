import db from "$lib/server/db/db.js";
import { checkWebhookUrl } from "$lib/server/notification/webhook_delivery.js";
import { clearFleetConfigCache, openFleetSecret, sealFleetSecret } from "$lib/server/probes/fleet/config.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  url?: string;
  /** Omitted to keep the key already stored. */
  secret?: string;
}

const MIN_SECRET_LENGTH = 16;

/**
 * KENER-112. Saves the Worker this org's fleet regions run from.
 *
 * HTTPS only: the request carries resolved checks and the response is a verdict
 * Kener publishes. The URL gets the same private-address check an outbound
 * webhook does, so a fleet URL cannot be pointed at the instance's own network.
 *
 * The key is sealed and never returned; the screen gets its last four characters.
 * Saving without one keeps the stored key, so the URL can change without the key
 * being typed again.
 */
export default {
  action: "setProbeFleet",
  audit: { targetType: "probe_fleet" },
  handler: async (data: Payload) => {
    const raw = String(data.url ?? "").trim();
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new ActionError(400, "The Worker URL is not valid");
    }
    if (url.protocol !== "https:") throw new ActionError(400, "The Worker URL must use https");
    // Refused rather than cut off: the Worker is only called at its origin.
    if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
      throw new ActionError(400, "Enter the Worker URL without a path, query or credentials");
    }
    const allowed = await checkWebhookUrl(url.toString());
    if (!allowed.allowed) throw new ActionError(400, allowed.reason ?? "The Worker URL is not allowed");
    const normalised = url.origin;

    const existing = await db.getProbeFleetConfig();
    const secret = typeof data.secret === "string" ? data.secret.trim() : "";
    if (!secret && !existing) throw new ActionError(400, "The shared key is required");
    if (!secret && existing && !openFleetSecret(existing.secret_encrypted)) {
      throw new ActionError(400, "The stored key cannot be read. Enter the shared key again");
    }
    if (secret && secret.length < MIN_SECRET_LENGTH) {
      throw new ActionError(400, `The shared key must be at least ${MIN_SECRET_LENGTH} characters`);
    }

    const sealed = secret
      ? sealFleetSecret(secret)
      : { secret_encrypted: existing!.secret_encrypted, secret_hint: existing!.secret_hint };
    await db.setProbeFleetConfig({ url: normalised, ...sealed });
    clearFleetConfigCache();
    return { url: normalised, secret_hint: sealed.secret_hint };
  },
} satisfies ActionDefinition<Payload>;

import db from "$lib/server/db/db.js";
import { callFleet } from "$lib/server/probes/fleet/client.js";
import { openFleetSecret } from "$lib/server/probes/fleet/config.js";
import { FLEET_VERSION } from "$lib/server/probes/fleet/wire.js";
import { newMessageId } from "$lib/server/probes/protocol.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

const TEST_TIMEOUT_MS = 10_000;

/**
 * KENER-112. Calls the saved Worker with no checks.
 *
 * An empty request is signed like any other and the Worker signs its answer, so
 * a pass proves the URL, the key and the response signature together. A failure
 * is returned as a sentence rather than thrown, because it is the answer.
 */
export default {
  action: "testProbeFleet",
  audit: { targetType: "probe_fleet" },
  handler: async () => {
    // Read from the row, not the cache: a test is about what is saved now.
    const config = await db.getProbeFleetConfig();
    if (!config) throw new ActionError(404, "No fleet Worker is saved");
    const secret = openFleetSecret(config.secret_encrypted);
    if (!secret) return { ok: false as const, error: "The stored key cannot be read. Save the shared key again" };

    const started = Date.now();
    try {
      await callFleet({
        url: config.url,
        secret,
        request: { v: FLEET_VERSION, id: newMessageId("t"), regions: [] },
        timeoutMs: TEST_TIMEOUT_MS,
      });
      return { ok: true as const, latency_ms: Date.now() - started };
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : "The Worker could not be called" };
    }
  },
} satisfies ActionDefinition;

import db from "$lib/server/db/db.js";
import { clearFleetConfigCache } from "$lib/server/probes/fleet/config.js";
import type { ActionDefinition } from "../../types.js";

/**
 * KENER-112. Forgets the Worker and its key.
 *
 * Fleet regions stay, with nothing to call: each of their monitors is checked
 * the other way from the next tick, as for any probe that is not there.
 */
export default {
  action: "deleteProbeFleet",
  audit: { targetType: "probe_fleet" },
  handler: async () => {
    const deleted = await db.deleteProbeFleetConfig();
    clearFleetConfigCache();
    return { deleted: deleted > 0 };
  },
} satisfies ActionDefinition;

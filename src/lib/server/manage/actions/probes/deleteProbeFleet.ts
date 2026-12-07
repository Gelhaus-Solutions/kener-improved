import db from "$lib/server/db/db.js";
import { clearFleetConfigCache } from "$lib/server/probes/fleet/config.js";
import { forgetFleetAgent } from "$lib/server/probes/fleet/connection.js";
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
    // State is only written by a call, so without this a region would say
    // CONNECTED for as long as no Worker is saved.
    for (const agent of await db.getProbeAgents()) {
      if (agent.transport !== "FLEET") continue;
      forgetFleetAgent(agent.id);
      await db.setProbeAgentConnection(agent.id, { connection_state: "DISCONNECTED" });
    }
    return { deleted: deleted > 0 };
  },
} satisfies ActionDefinition;

import { CreateMaintenance } from "$lib/server/controllers/maintenanceController.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";
import { pagesOfMonitorEntries } from "../../pageTargets.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "createMaintenance",
  pageTargets: (data) => (data.is_global === "NO" ? pagesOfMonitorEntries(data.monitors) : "ALL"),
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    resp = await CreateMaintenance(data);
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

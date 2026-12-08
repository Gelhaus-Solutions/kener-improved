import { AddMonitorToMaintenance } from "$lib/server/controllers/maintenanceController.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";
import { mergeTargets, pagesOfMaintenance, pagesOfMonitors } from "../../pageTargets.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "addMonitorToMaintenance",
  pageTargets: async (data) =>
    mergeTargets(
      await pagesOfMaintenance(data.maintenance_id, { mayBeEmpty: true }),
      await pagesOfMonitors([data.monitor_tag]),
    ),
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    await AddMonitorToMaintenance(data.maintenance_id, data.monitor_tag);
    resp = { success: true };
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

import { UpdateMaintenanceEvent } from "$lib/server/controllers/maintenanceController.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";
import { mergeTargets, pagesOfMaintenance, pagesOfMaintenanceEvent } from "../../pageTargets.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "updateMaintenanceEvent",
  pageTargets: async (data) =>
    mergeTargets(
      await pagesOfMaintenanceEvent(data.id),
      // The payload is written as it is, so it could move the event.
      data.maintenance_id === undefined ? [] : await pagesOfMaintenance(data.maintenance_id),
    ),
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    const { id, ...updateData } = data;
    await UpdateMaintenanceEvent(id, updateData);
    resp = { success: true };
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

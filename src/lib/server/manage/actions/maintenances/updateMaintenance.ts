import { UpdateMaintenance } from "$lib/server/controllers/maintenanceController.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";
import { mergeTargets, pagesOfMaintenance, pagesOfMonitorEntries } from "../../pageTargets.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "updateMaintenance",
  pageTargets: async (data) =>
    mergeTargets(
      await pagesOfMaintenance(data.id, { mayBeEmpty: !!data.monitors?.length }),
      data.is_global === undefined || data.is_global === "NO" ? [] : "ALL",
      await pagesOfMonitorEntries(data.monitors),
    ),
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    const { id, ...updateData } = data;
    await UpdateMaintenance(id, updateData);
    resp = { success: true };
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

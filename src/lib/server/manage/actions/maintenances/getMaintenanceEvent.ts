import { GetMaintenanceEventById } from "$lib/server/controllers/maintenanceController.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "getMaintenanceEvent",
  api: true,
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    resp = await GetMaintenanceEventById(data.id);
    if (!resp) {
      throw new Error("Maintenance event not found");
    }
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

import { UpdateMonitorAlertV2Status } from "$lib/server/controllers/monitorAlertConfigController.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";
import { pagesOfAlert } from "../../pageTargets.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "updateMonitorAlertV2Status",
  pageTargets: (data) => pagesOfAlert(data.id),
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    resp = await UpdateMonitorAlertV2Status(data.id, data.status);
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

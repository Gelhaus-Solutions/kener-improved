import { ToggleMonitorAlertConfigStatus } from "$lib/server/controllers/monitorAlertConfigController.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";
import { pagesOfAlertConfig } from "../../pageTargets.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "toggleMonitorAlertConfigStatus",
  pageTargets: (data) => pagesOfAlertConfig(data.id),
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    resp = await ToggleMonitorAlertConfigStatus(data.id);
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

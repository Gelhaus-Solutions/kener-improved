import { UpdateTriggerData } from "$lib/server/controllers/controller.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";
import { pagesOfMonitorId } from "../../pageTargets.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "updateMonitorTriggers",
  pageTargets: (data) => pagesOfMonitorId(data.id),
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    resp = await UpdateTriggerData(data);
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

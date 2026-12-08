import { DeleteMonitorCompletelyUsingTag } from "$lib/server/controllers/controller.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";
import { pagesOfMonitors } from "../../pageTargets.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "deleteMonitor",
  pageTargets: (data) => pagesOfMonitors([data.tag]),
  audit: { targetType: "monitor" },
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    resp = await DeleteMonitorCompletelyUsingTag(data.tag);
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

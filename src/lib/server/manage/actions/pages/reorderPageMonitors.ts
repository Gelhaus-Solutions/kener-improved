import { ReorderPageMonitors } from "$lib/server/controllers/pagesController.js";
import { pageRef } from "../../pageTargets.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "reorderPageMonitors",
  pageTargets: (data) => pageRef(data.page_id),
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    await ReorderPageMonitors(data.page_id, data.monitor_tags);
    resp = { success: true };
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

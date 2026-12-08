import { AddMonitorToPage } from "$lib/server/controllers/pagesController.js";
import { mergeTargets, pageRef, pagesOfMonitors } from "../../pageTargets.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "addMonitorToPage",
  // The monitor too: putting one on a page is how a limit would gain it, or take it from another.
  pageTargets: async (data) => mergeTargets(pageRef(data.page_id), await pagesOfMonitors([data.monitor_tag])),
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    await AddMonitorToPage(data.page_id, data.monitor_tag);
    resp = { success: true };
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

import { DeleteMonitorCompletelyUsingTag } from "$lib/server/controllers/controller.js";
import { AssertMonitorNotManaged } from "$lib/server/config/managed.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "deleteMonitor",
  audit: { targetType: "monitor" },
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    await AssertMonitorNotManaged(data.tag);
    resp = await DeleteMonitorCompletelyUsingTag(data.tag);
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

import { ListDockerContainers } from "$lib/server/controllers/dockerController.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";
import { pagesOfMonitorId } from "../../pageTargets.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "listDockerContainers",
  pageTargets: (data) => pagesOfMonitorId(data.monitor_id),
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    resp = await ListDockerContainers(data.type_data, data.monitor_id);
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

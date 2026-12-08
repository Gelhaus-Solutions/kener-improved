import { GetIncidentActiveComments } from "$lib/server/controllers/controller.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "getComments",
  api: true,
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    resp = await GetIncidentActiveComments(data.incident_id);
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

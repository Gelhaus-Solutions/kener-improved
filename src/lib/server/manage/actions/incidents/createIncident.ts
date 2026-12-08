import { CreateIncident } from "$lib/server/controllers/controller.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "createIncident",
  pageTargets: (data) => (data.is_global === "NO" ? [] : "ALL"),
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    resp = await CreateIncident(data);
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

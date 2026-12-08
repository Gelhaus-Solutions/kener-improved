import { DeleteIncident } from "$lib/server/controllers/controller.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";
import { pagesOfIncident } from "../../pageTargets.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "deleteIncident",
  pageTargets: (data) => pagesOfIncident(data.incident_id),
  audit: { targetType: "incident" },
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    resp = await DeleteIncident(data.incident_id);
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

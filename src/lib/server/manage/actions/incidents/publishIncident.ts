import { GetIncidentByIDDashboard, PublishIncident } from "$lib/server/controllers/controller.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";
import { pagesOfIncident } from "../../pageTargets.js";

interface Payload {
  id?: number | string;
}

/** KENER-159: a draft incident goes public. */
export default {
  action: "publishIncident",
  pageTargets: (data) => pagesOfIncident(data.id),
  audit: {
    targetType: "incident",
    snapshot: async (data) => (data.id ? await GetIncidentByIDDashboard({ incident_id: Number(data.id) }) : undefined),
  },
  handler: async (data: Payload) => {
    const incidentId = Number(data.id);
    if (!Number.isInteger(incidentId) || incidentId <= 0) {
      throw new ActionError(400, "An incident id is required");
    }
    try {
      await PublishIncident(incidentId);
    } catch (err) {
      throw new ActionError(400, err instanceof Error ? err.message : String(err));
    }
    return { published: true };
  },
} satisfies ActionDefinition<Payload>;

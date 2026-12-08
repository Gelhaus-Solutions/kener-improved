import { GetIncidentBlastRadius } from "$lib/server/incidents/blastRadius.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  incident_id?: number | string;
  id?: number | string;
}

/** J4: the components, pages and regions an incident reaches. */
export default {
  action: "getIncidentBlastRadius",
  api: true,
  permission: "incidents.read",
  handler: async (data: Payload) => {
    const incidentId = Number(data.incident_id ?? data.id);
    if (!Number.isInteger(incidentId) || incidentId <= 0) {
      throw new ActionError(400, "An incident id is required");
    }
    const radius = await GetIncidentBlastRadius(incidentId);
    if (!radius) throw new ActionError(404, "Incident not found");
    return radius;
  },
} satisfies ActionDefinition<Payload>;

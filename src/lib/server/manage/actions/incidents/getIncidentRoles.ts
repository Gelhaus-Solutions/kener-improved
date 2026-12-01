import { GetIncidentRoles } from "$lib/server/incidents/roles.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  id?: number | string;
  incident_id?: number | string;
}

/** KENER-80: an incident's current commander and comms lead, and the handoff log. */
export default {
  action: "getIncidentRoles",
  permission: "incidents.read",
  handler: async (data: Payload) => {
    const incidentId = Number(data.incident_id ?? data.id);
    if (!Number.isInteger(incidentId) || incidentId <= 0) throw new ActionError(400, "An incident id is required");
    const roles = await GetIncidentRoles(incidentId);
    if (!roles) throw new ActionError(404, "Incident not found");
    return roles;
  },
} satisfies ActionDefinition<Payload>;

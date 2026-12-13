import { GetIncidentLinks, IncidentLinkError } from "$lib/server/incidents/links.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  incident_id?: number | string;
}

/** KENER-79. Every link on an incident, internal ones included. */
export default {
  action: "getIncidentLinks",
  handler: async (data: Payload) => {
    try {
      return await GetIncidentLinks(Number(data.incident_id));
    } catch (err) {
      if (err instanceof IncidentLinkError) throw new ActionError(err.status, err.message);
      throw err;
    }
  },
} satisfies ActionDefinition<Payload>;

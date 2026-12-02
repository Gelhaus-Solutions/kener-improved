import { DeleteIncidentLink, IncidentLinkError } from "$lib/server/incidents/links.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  incident_id?: number | string;
  link_id?: number | string;
}

/** KENER-79. Removes a link from an incident. */
export default {
  action: "deleteIncidentLink",
  handler: async (data: Payload) => {
    try {
      return await DeleteIncidentLink(Number(data.incident_id), Number(data.link_id));
    } catch (err) {
      if (err instanceof IncidentLinkError) throw new ActionError(err.status, err.message);
      throw err;
    }
  },
} satisfies ActionDefinition<Payload>;

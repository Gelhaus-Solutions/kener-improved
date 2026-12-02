import { AddIncidentLink, IncidentLinkError, UpdateIncidentLink } from "$lib/server/incidents/links.js";
import type { IncidentLinkInput } from "$lib/server/types/incidentLink.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload extends IncidentLinkInput {
  incident_id?: number | string;
  /** Present to edit that link, absent to add one. */
  link_id?: number | string;
}

/** KENER-79. Adds a link to an incident, or edits one. A new link is internal unless `is_public` is true. */
export default {
  action: "saveIncidentLink",
  handler: async (data: Payload) => {
    const incidentId = Number(data.incident_id);
    const input: IncidentLinkInput = { label: data.label, url: data.url, kind: data.kind, is_public: data.is_public };
    try {
      if (data.link_id === undefined || data.link_id === null || data.link_id === "") {
        return await AddIncidentLink(incidentId, input);
      }
      return await UpdateIncidentLink(incidentId, Number(data.link_id), input);
    } catch (err) {
      if (err instanceof IncidentLinkError) throw new ActionError(err.status, err.message);
      throw err;
    }
  },
} satisfies ActionDefinition<Payload>;

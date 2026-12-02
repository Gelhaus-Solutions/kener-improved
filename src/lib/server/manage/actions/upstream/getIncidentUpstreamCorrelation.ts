import { CorrelateIncidentWithUpstream } from "$lib/server/upstream/correlate.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  incident_id?: number | string;
}

/** KENER-73 (J2). Upstream incidents that overlap an incident in time. */
export default {
  action: "getIncidentUpstreamCorrelation",
  handler: async (data: Payload) => {
    const correlations = await CorrelateIncidentWithUpstream(Number(data.incident_id));
    if (correlations === null) throw new ActionError(404, `Incident with id '${data.incident_id}' not found`);
    return correlations;
  },
} satisfies ActionDefinition<Payload>;

import type { PageServerLoad } from "./$types";
import { error } from "@sveltejs/kit";
import {
  GetIncidentById,
  GetIncidentCommentsByIncidentId,
  GetAffectedMonitorsByIncidentId,
} from "$lib/server/controllers/dashboardController.js";
import { GetPublishedPostmortem } from "$lib/server/incidents/postmortem.js";
import { ReadableTags } from "$lib/server/access/readerAccess";

export const load: PageServerLoad = async ({ params, parent }) => {
  const { incident_id } = params;
  const incidentIdNum = Number(incident_id);
  if (isNaN(incidentIdNum)) {
    throw error(400, { message: "Invalid incident ID" });
  }

  // Fetch incident details
  const incident = await GetIncidentById(incidentIdNum);
  if (!incident) {
    throw error(404, { message: "Incident not found" });
  }
  const { canSeeHiddenMonitors } = await parent();
  // KENER-63: a monitor only on pages closed to the reader is not listed, and an
  // incident with nothing else left is as absent as one on hidden monitors.
  const allAffected = await GetAffectedMonitorsByIncidentId(incidentIdNum, canSeeHiddenMonitors);
  const readable = new Set(await ReadableTags(allAffected.map((m) => m.monitor_tag)));
  const affectedMonitors = allAffected.filter((m) => readable.has(m.monitor_tag));
  if (incident.is_global !== "YES" && affectedMonitors.length === 0) {
    throw error(404, { message: "Incident not found" });
  }
  const comments = await GetIncidentCommentsByIncidentId(incidentIdNum);

  // C1. `GetPublishedPostmortem` rather than the draft-inclusive reader, and the
  // two are separate functions rather than one with a flag precisely so that this
  // line cannot accidentally publish a draft somebody is still writing.
  const postmortem = await GetPublishedPostmortem(incidentIdNum);

  return {
    ...{ incident, comments, affectedMonitors, postmortem },
  };
};

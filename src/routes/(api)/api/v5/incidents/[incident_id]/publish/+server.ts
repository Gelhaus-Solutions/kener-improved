import { json, type RequestHandler } from "@sveltejs/kit";
import db from "$lib/server/db/db";
import { PublishIncident } from "$lib/server/controllers/incidentController";
import { serializeIncident, apiError } from "$lib/server/api/v5/incidents.js";

/**
 * KENER-159. Publishes a draft: the status page shows it, webhooks get
 * `incident.created` and subscribers its first update. Its own request, like a
 * postmortem's publish, so no edit makes a draft public by accident.
 */
export const POST: RequestHandler = async ({ params }) => {
  const incidentId = Number(params.incident_id);
  try {
    await PublishIncident(incidentId);
  } catch (e) {
    return json(apiError("BAD_REQUEST", e instanceof Error ? e.message : "Could not publish"), { status: 400 });
  }
  const row = await db.getIncidentById(incidentId);
  if (!row) return json(apiError("NOT_FOUND", "Incident not found"), { status: 404 });
  return json({ incident: await serializeIncident(row, { comments: true, durations: true, postmortem: true }) });
};

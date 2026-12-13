import { json, type RequestHandler } from "@sveltejs/kit";
import { GetMaintenanceUpdates, PostMaintenanceUpdate } from "$lib/server/controllers/maintenanceController";
import { badRequest, eventInPath, readUpdateText, toV5MaintenanceUpdate } from "$lib/server/api/v5/maintenances.js";

export const GET: RequestHandler = async ({ locals, params }) => {
  const eventId = await eventInPath(locals.maintenance!.id, params.event_id);
  if (eventId instanceof Response) return eventId;

  return json({ updates: (await GetMaintenanceUpdates(eventId)).map(toV5MaintenanceUpdate) });
};

export const POST: RequestHandler = async ({ locals, params, request }) => {
  const maintenance = locals.maintenance!;
  const eventId = await eventInPath(maintenance.id, params.event_id);
  if (eventId instanceof Response) return eventId;

  const text = await readUpdateText(request);
  if (text instanceof Response) return text;

  try {
    const update = await PostMaintenanceUpdate(maintenance.id, eventId, text);
    return json({ update: toV5MaintenanceUpdate(update) }, { status: 201 });
  } catch (err) {
    return badRequest(err instanceof Error ? err.message : "Failed to post update");
  }
};

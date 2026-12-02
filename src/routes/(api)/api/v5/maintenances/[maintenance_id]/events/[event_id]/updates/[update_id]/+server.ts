import { json, type RequestHandler } from "@sveltejs/kit";
import { DeleteMaintenanceUpdate, EditMaintenanceUpdate } from "$lib/server/controllers/maintenanceController";
import {
  badRequest,
  eventInPath,
  readUpdateText,
  toV5MaintenanceUpdate,
  updateInPath,
} from "$lib/server/api/v5/maintenances.js";

export const GET: RequestHandler = async ({ locals, params }) => {
  const eventId = await eventInPath(locals.maintenance!.id, params.event_id);
  if (eventId instanceof Response) return eventId;
  const update = await updateInPath(eventId, params.update_id);
  if (update instanceof Response) return update;

  return json({ update: toV5MaintenanceUpdate(update) });
};

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
  const maintenance = locals.maintenance!;
  const eventId = await eventInPath(maintenance.id, params.event_id);
  if (eventId instanceof Response) return eventId;
  const update = await updateInPath(eventId, params.update_id);
  if (update instanceof Response) return update;

  const text = await readUpdateText(request);
  if (text instanceof Response) return text;

  try {
    const edited = await EditMaintenanceUpdate(maintenance.id, eventId, update.id, text);
    return json({ update: toV5MaintenanceUpdate(edited) });
  } catch (err) {
    return badRequest(err instanceof Error ? err.message : "Failed to edit update");
  }
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
  const maintenance = locals.maintenance!;
  const eventId = await eventInPath(maintenance.id, params.event_id);
  if (eventId instanceof Response) return eventId;
  const update = await updateInPath(eventId, params.update_id);
  if (update instanceof Response) return update;

  await DeleteMaintenanceUpdate(maintenance.id, eventId, update.id);
  return json({ message: `Update with id '${update.id}' deleted successfully` });
};

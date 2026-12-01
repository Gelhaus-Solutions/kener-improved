import { json, type RequestHandler } from "@sveltejs/kit";
import type { BadRequestResponse, MaintenanceUpdateItemResponse, WriteMaintenanceUpdateRequest } from "$lib/types/api";
import { DeleteMaintenanceUpdate, EditMaintenanceUpdate } from "$lib/server/controllers/maintenanceController";
import { readRequestBody } from "$lib/server/requestBody";
import { eventInPath, formatMaintenanceUpdate, updateInPath } from "../shared";

const OPERATION = "/api/v4/maintenances/{maintenance_id}/events/{event_id}/updates/{update_id}";

export const GET: RequestHandler = async ({ locals, params }) => {
  const eventId = await eventInPath(locals.maintenance!.id, params.event_id);
  if (eventId instanceof Response) return eventId;
  const update = await updateInPath(eventId, params.update_id);
  if (update instanceof Response) return update;

  const response: MaintenanceUpdateItemResponse = { update: formatMaintenanceUpdate(update) };
  return json(response);
};

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
  const maintenance = locals.maintenance!;
  const eventId = await eventInPath(maintenance.id, params.event_id);
  if (eventId instanceof Response) return eventId;
  const update = await updateInPath(eventId, params.update_id);
  if (update instanceof Response) return update;

  const body = await readRequestBody<WriteMaintenanceUpdateRequest>(request, `PATCH ${OPERATION}`);
  if (body instanceof Response) return body;

  try {
    const edited = await EditMaintenanceUpdate(maintenance.id, eventId, update.id, body.update_text);
    const response: MaintenanceUpdateItemResponse = { update: formatMaintenanceUpdate(edited) };
    return json(response);
  } catch (err) {
    const errorResponse: BadRequestResponse = {
      error: { code: "BAD_REQUEST", message: err instanceof Error ? err.message : "Failed to edit update" },
    };
    return json(errorResponse, { status: 400 });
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

import { json, type RequestHandler } from "@sveltejs/kit";
import type {
  BadRequestResponse,
  GetMaintenanceUpdatesListResponse,
  MaintenanceUpdateItemResponse,
  WriteMaintenanceUpdateRequest,
} from "$lib/types/api";
import { GetMaintenanceUpdates, PostMaintenanceUpdate } from "$lib/server/controllers/maintenanceController";
import { readRequestBody } from "$lib/server/requestBody";
import { eventInPath, formatMaintenanceUpdate } from "./shared";

const OPERATION = "/api/v4/maintenances/{maintenance_id}/events/{event_id}/updates";

export const GET: RequestHandler = async ({ locals, params }) => {
  const eventId = await eventInPath(locals.maintenance!.id, params.event_id);
  if (eventId instanceof Response) return eventId;

  const response: GetMaintenanceUpdatesListResponse = {
    updates: (await GetMaintenanceUpdates(eventId)).map(formatMaintenanceUpdate),
  };
  return json(response);
};

export const POST: RequestHandler = async ({ locals, params, request }) => {
  const maintenance = locals.maintenance!;
  const eventId = await eventInPath(maintenance.id, params.event_id);
  if (eventId instanceof Response) return eventId;

  const body = await readRequestBody<WriteMaintenanceUpdateRequest>(request, `POST ${OPERATION}`);
  if (body instanceof Response) return body;

  try {
    const update = await PostMaintenanceUpdate(maintenance.id, eventId, body.update_text);
    const response: MaintenanceUpdateItemResponse = { update: formatMaintenanceUpdate(update) };
    return json(response, { status: 201 });
  } catch (err) {
    const errorResponse: BadRequestResponse = {
      error: { code: "BAD_REQUEST", message: err instanceof Error ? err.message : "Failed to post update" },
    };
    return json(errorResponse, { status: 400 });
  }
};

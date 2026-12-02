import { json } from "@sveltejs/kit";
import db from "../../db/db.js";
import { parseDbTimestamp } from "../../tool.js";
import type { MaintenanceUpdateRecord } from "../../types/db.js";
import { apiError } from "./incidents.js";

// KENER-160. v5 maintenance event updates. v4 is frozen (see ./incidents.ts).

export interface V5MaintenanceUpdate {
  id: number;
  maintenance_id: number;
  maintenance_event_id: number;
  update_text: string;
  /** The occurrence's status when the update was posted */
  event_status: string;
  posted_at: number;
  created_at: string;
  updated_at: string;
}

export function toV5MaintenanceUpdate(update: MaintenanceUpdateRecord): V5MaintenanceUpdate {
  return {
    id: update.id,
    maintenance_id: update.maintenance_id,
    maintenance_event_id: update.maintenance_event_id,
    update_text: update.update_text,
    event_status: update.event_status,
    posted_at: update.posted_at,
    created_at: parseDbTimestamp(update.created_at).toISOString(),
    updated_at: parseDbTimestamp(update.updated_at).toISOString(),
  };
}

export const badRequest = (message: string): Response => json(apiError("BAD_REQUEST", message), { status: 400 });

const notFound = (message: string): Response => json(apiError("NOT_FOUND", message), { status: 404 });

/** The occurrence named in the path, when it belongs to the maintenance the middleware resolved. */
export async function eventInPath(maintenanceId: number, rawEventId: string | undefined): Promise<number | Response> {
  const eventId = parseInt(rawEventId ?? "", 10);
  const event = isNaN(eventId) ? undefined : await db.getMaintenanceEventById(eventId);
  if (!event || event.maintenance_id !== maintenanceId) {
    return notFound(`Event with id '${rawEventId}' not found for this maintenance`);
  }
  return eventId;
}

/** The update named in the path, when it belongs to that occurrence. */
export async function updateInPath(
  eventId: number,
  rawUpdateId: string | undefined,
): Promise<MaintenanceUpdateRecord | Response> {
  const updateId = parseInt(rawUpdateId ?? "", 10);
  const update = isNaN(updateId) ? undefined : await db.getMaintenanceUpdateById(updateId);
  if (!update || update.maintenance_event_id !== eventId) {
    return notFound(`Update with id '${rawUpdateId}' not found for this event`);
  }
  return update;
}

/** `update_text` from a JSON body; emptiness is the controller's to refuse. */
export async function readUpdateText(request: Request): Promise<string | Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return badRequest("Invalid JSON body");
  }
  const text = (body as { update_text?: unknown } | null)?.update_text;
  if (typeof text !== "string") return badRequest("update_text must be a string");
  return text;
}

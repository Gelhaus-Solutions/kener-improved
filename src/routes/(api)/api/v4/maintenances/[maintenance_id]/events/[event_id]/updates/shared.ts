import { json } from "@sveltejs/kit";
import db from "$lib/server/db/db";
import { parseDbTimestamp } from "$lib/server/tool";
import type { MaintenanceUpdateRecord } from "$lib/server/types/db";
import type { MaintenanceUpdateResponse, NotFoundResponse } from "$lib/types/api";

export function formatMaintenanceUpdate(update: MaintenanceUpdateRecord): MaintenanceUpdateResponse {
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

export const notFound = (message: string): Response =>
  json({ error: { code: "NOT_FOUND", message } } satisfies NotFoundResponse, { status: 404 });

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

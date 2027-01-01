import type { PageServerLoad } from "./$types";
import { error } from "@sveltejs/kit";
import {
  GetMaintenanceWithEvents,
  GetMaintenanceMonitors,
  GetMaintenanceEventById,
  GetMaintenanceUpdates,
} from "$lib/server/controllers/maintenanceController.js";
import db from "$lib/server/db/db";
<<<<<<< HEAD
import { GetVisiblePublicMonitorsByTags } from "$lib/server/controllers/publicMonitorResolver";
=======
import { GetNowTimestampUTC } from "$lib/server/tool";
>>>>>>> 647f20ce842d427c3b99e35695b11a142f0402c0
import type { MaintenanceEventRecord } from "$lib/server/db/dbimpl";

export const load: PageServerLoad = async ({ params, url, parent }) => {
  const { maintenance_id } = params;
  let idType = "event";

  // Determine if the maintenance_id is an event ID or a maintenance ID
  if (url.searchParams.get("type") === "maintenance") {
    idType = "maintenance";
  }

  const eventIdNum = Number(maintenance_id);
  if (isNaN(eventIdNum)) {
    throw error(400, { message: "Invalid maintenance event ID" });
  }

  // First fetch the maintenance event to get the maintenance_id
  let maintenanceId: number;
  let maintenanceEvent: MaintenanceEventRecord | null = null;
  if (idType === "event") {
    maintenanceEvent = await GetMaintenanceEventById(eventIdNum);
    if (!maintenanceEvent) {
      throw error(404, { message: "Maintenance event not found" });
    }
    maintenanceId = maintenanceEvent.maintenance_id;
    //
  } else {
    maintenanceId = eventIdNum;
  }

  // Fetch maintenance details with events using the maintenance_id from the event
  const maintenance = await GetMaintenanceWithEvents(maintenanceId);
  if (!maintenance) {
    throw error(404, { message: "Maintenance not found" });
  }
  if (!maintenanceEvent) {
    maintenanceEvent = (await db.getNearestMaintenanceEvent(maintenanceId, GetNowTimestampUTC())) ?? null;
  }

  //if maintenanceEvent is still null, throw error
  if (!maintenanceEvent) {
    throw error(404, { message: "Maintenance event not found" });
  }

  // Fetch monitor tags for this maintenance
  const monitorRecords = await GetMaintenanceMonitors(maintenanceId);
  const monitorTags = monitorRecords.map((m) => m.monitor_tag);

  // Fetch full monitor details (name, image, etc.)
  let affectedMonitors: Array<{
    monitor_tag: string;
    /** The per-org public name (I3e), which is what the link on this page carries. */
    monitor_slug: string;
    monitor_name: string;
    monitor_image: string | null;
    monitor_impact: string;
  }> = [];

  if (monitorTags.length > 0) {
    // KENER-126: this filtered hidden monitors but not inactive ones, which is a
    // third hand-rolled spelling of a rule that now has one definition. Folding
    // it in also stops a deactivated monitor being listed as affected by an
    // upcoming maintenance, which it no longer is. Hidden monitors stay for a
    // reader whose role has monitors.read (upstream #697).
    const { canSeeHiddenMonitors } = await parent();
    const monitors = await GetVisiblePublicMonitorsByTags(monitorTags, canSeeHiddenMonitors);
    affectedMonitors = monitors.map((m) => ({
      monitor_tag: m.tag,
      monitor_slug: m.slug || m.tag,
      monitor_name: m.name,
      monitor_image: m.image || null,
      monitor_impact: monitorRecords.find((mr) => mr.monitor_tag === m.tag)?.monitor_impact || "",
    }));
  }

  if (maintenance.is_global !== "YES" && affectedMonitors.length === 0) {
    throw error(404, { message: "Maintenance not found" });
  }

  // KENER-160. The progress posts of the occurrence shown, newest first.
  const updates = (await GetMaintenanceUpdates(maintenanceEvent.id)).reverse();

  const visibleTags = new Set(affectedMonitors.map((m) => m.monitor_tag));
  return {
    ...{
      maintenance: { ...maintenance, monitors: maintenance.monitors?.filter((m) => visibleTags.has(m.monitor_tag)) },
      maintenanceEvent, // The specific event that was clicked
      affectedMonitors,
<<<<<<< HEAD
      updates,
=======
      updates: await db.getMaintenanceUpdatesByEventIds([maintenanceEvent.id]),
>>>>>>> 647f20ce842d427c3b99e35695b11a142f0402c0
    },
  };
};

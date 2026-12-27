import { json, error } from "@sveltejs/kit";
import type { APIServerRequest } from "$lib/server/types/api-server";
import { CanSeeHiddenMonitors, GetLoggedInSession } from "$lib/server/controllers/userController";
import db from "$lib/server/db/db";
<<<<<<< HEAD
import {
  BeginningOfDay,
  GetMinuteStartNowTimestampUTC,
  GetMinuteStartTimestampUTC,
  ParseUptime,
  UptimeCalculator,
} from "$lib/server/tool";
import { ResolveVisiblePublicMonitor } from "../../controllers/publicMonitorResolver.js";
=======
import { GetMonitorsParsed } from "../../controllers/monitorsController";
import { ParseDayRange } from "../dayRange";
>>>>>>> fa1ffd13c8619d61856bf488247cfbb0503fac39
import type { TimestampStatusCount } from "$lib/server/types/db";

interface DayDetailRequest {
  tag: string;
}

export default async function post(req: APIServerRequest): Promise<Response> {
  const body = req.body as DayDetailRequest;

  if (!body.tag) {
    return error(400, { message: "tag is required" });
  }

  const { start: startOfDayTodayAtTz, end: nowAtTz } = ParseDayRange(req.body);

  // Visible, not merely existing (KENER-126), hidden ones included for a reader
  // whose role has monitors.read (upstream #697). Only `monitor.tag` is used
  // below, so the raw record this returns is all this endpoint ever needed.
  const canSeeHidden = await CanSeeHiddenMonitors(await GetLoggedInSession(req.cookies));
  const monitor = await ResolveVisiblePublicMonitor(body.tag, canSeeHidden);
  if (!monitor) {
    return error(404, { message: "Monitor not found" });
  }

  // Get raw monitoring data for the day
  const rawData = await db.getMaintenanceEventsForEventsByDateRangeMonitor(startOfDayTodayAtTz, nowAtTz, monitor.tag);

  return json({
    maintenances: rawData,
  });
}

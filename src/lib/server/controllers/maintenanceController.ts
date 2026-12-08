import db from "../db/db.js";
import { addDays, formatDistanceStrict } from "date-fns";
import { getOccurrences, isValidTimezone } from "../../maintenanceOccurrences.js";
import type {
  MaintenanceRecord,
  MaintenanceRecordInsert,
  MaintenanceEventRecord,
  MaintenanceEventRecordInsert,
  MaintenanceEventRecordDetailed,
  MaintenanceMonitorRecord,
  MaintenanceFilter,
  MaintenanceEventFilter,
  MaintenanceUpdateRecord,
} from "../types/db.js";
import { GetMinuteStartNowTimestampUTC, GetNowTimestampUTC } from "../tool.js";
import {
  maintenanceToVariables,
  maintenanceUpdateToVariables,
  siteDataToVariables,
} from "../notification/notification_utils.js";
import { GetAllSiteData } from "./controller.js";
import subscriberQueue from "../queues/subscriberQueue.js";
import GC from "../../global-constants";
import seedSiteData from "../db/seedSiteData.js";
import { emit } from "../events/emit.js";
import { afterCommit } from "../db/trxContext.js";
import { currentOrgId } from "../events/eventContext.js";
import type { EventType } from "$lib/event-taxonomy.js";
import {
  MAX_LEAD_SECONDS,
  dueReminder,
  eventWindowSeconds,
  noticeBodyError,
  parseLeadTimeMinutes,
  passedLead,
  readyBufferSeconds,
  resolveLeadTimes,
  sendsNotice,
  serializeLeadTimes,
  serializeNotice,
} from "../../maintenanceLeadTimes.js";

// ============ Event emission ============

/**
 * Records one maintenance-event status transition on the bus.
 *
 * One helper rather than five copies, because the interesting part is the
 * idempotency key and five hand-written keys is five chances to get it subtly
 * different. The key is `<type>:<event id>:<transition_seq>`:
 *
 *   the event id      scopes it to one occurrence
 *   the transition_seq lets a *genuine* re-entry into a status through
 *
 * Without the sequence, an event that legitimately reaches ONGOING twice (the
 * READY path and the catch-up path both exist) would have its second, real
 * transition swallowed as a duplicate and nobody would be told the maintenance
 * started. See the migration that added the column.
 *
 * Callers must already be inside `db.withTransaction` together with the status
 * write. That is what closes the gap this code used to have, where a crash
 * between updating the status and pushing the notification lost the
 * notification permanently.
 */
/**
 * Emits one maintenance transition and returns the event id.
 *
 * The id is returned so the subscriber notification that follows can be tied
 * back to the event that caused it. Without that link the maintenance emails
 * write no `event_deliveries` rows at all, and the H8c shadow diff has a
 * rehearsal on one side and nothing on the other, which is unreadable: an empty
 * live side looks identical whether the old path sent nothing or simply never
 * recorded what it sent.
 */
async function emitMaintenanceTransition(
  type: EventType,
  event: Pick<MaintenanceEventRecord, "id" | "maintenance_id" | "start_date_time" | "end_date_time" | "status">,
  transitionSeq: number,
  extra: Record<string, unknown> = {},
  /** Tells apart events of one type that share a transition_seq, as reminders at different lead times do. */
  keySuffix?: string,
): Promise<string> {
  const { event_id } = await emit({
    org_id: currentOrgId(),
    type,
    aggregate_id: event.id,
    idempotency_key: `${type}:${event.id}:${transitionSeq}${keySuffix ? `:${keySuffix}` : ""}`,
    payload: {
      maintenance_event_id: event.id,
      maintenance_id: event.maintenance_id,
      start_date_time: event.start_date_time,
      end_date_time: event.end_date_time,
      status: event.status,
      transition_seq: transitionSeq,
      ...extra,
    },
  });
  return event_id;
}

/**
 * A shallow before/after over only the fields the caller actually sent.
 *
 * Deliberately not the whole record: an event that restates every column on
 * every edit makes a consumer diff it again to find out what happened, and hides
 * a one-field change inside twenty unchanged ones.
 */
function maintenanceDiff(
  before: MaintenanceRecord,
  patch: Partial<MaintenanceRecordInsert>,
): { before: Record<string, unknown>; after: Record<string, unknown> } | undefined {
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  for (const [key, next] of Object.entries(patch)) {
    if (next === undefined) continue;
    const previous = (before as unknown as Record<string, unknown>)[key];
    if (previous === next) continue;
    b[key] = previous;
    a[key] = next;
  }
  return Object.keys(a).length > 0 ? { before: b, after: a } : undefined;
}

// ============ Input Interfaces ============

export interface MonitorWithStatusInput {
  monitor_tag: string;
  monitor_impact: "UP" | "DOWN" | "DEGRADED" | "MAINTENANCE";
}

export interface CreateMaintenanceInput {
  title: string;
  description?: string | null;
  start_date_time: number; // Unix timestamp - when the first occurrence starts
  rrule: string; // iCalendar RRULE string (e.g., FREQ=WEEKLY;BYDAY=SU or FREQ=MINUTELY;COUNT=1)
  timezone?: string | null; // IANA time zone the rrule repeats in; empty repeats in UTC
  duration_seconds: number; // Duration of each maintenance window in seconds
  // Monitors with their status during maintenance
  monitors?: MonitorWithStatusInput[];
  is_global?: string;
  /** KENER-82. Minutes before the start at which a reminder goes out; empty or null follows the site setting. */
  reminder_lead_times?: number[] | null;
  /** KENER-82. This window's start and end notices; null follows the site setting. */
  notify_started?: boolean | null;
  notify_ended?: boolean | null;
}

export interface UpdateMaintenanceInput {
  /** D4. YES silences alerting for the window, NO keeps paging through it. */
  suppress_alerts?: string;
  title?: string;
  description?: string | null;
  start_date_time?: number;
  rrule?: string;
  timezone?: string | null;
  duration_seconds?: number;
  status?: "ACTIVE" | "INACTIVE";
  monitors?: MonitorWithStatusInput[];
  is_global?: string;
  /** KENER-82. Minutes before the start at which a reminder goes out; empty or null follows the site setting. */
  reminder_lead_times?: number[] | null;
  /** KENER-82. This window's start and end notices; null follows the site setting. */
  notify_started?: boolean | null;
  notify_ended?: boolean | null;
}

export interface CreateMaintenanceEventInput {
  maintenance_id: number;
  start_date_time: number;
  end_date_time: number;
}

export interface MaintenanceMonitorWithStatus {
  monitor_tag: string;
  monitor_impact: "UP" | "DOWN" | "DEGRADED" | "MAINTENANCE";
}

export interface MaintenanceWithMonitors extends MaintenanceRecord {
  monitors?: MaintenanceMonitorWithStatus[];
}

export interface MaintenanceWithEvents extends MaintenanceWithMonitors {
  events?: MaintenanceEventRecord[];
  upcoming_event?: MaintenanceEventRecord | null;
}

// ============ Helper to determine event status ============

/**
 * Determine the initial status of a maintenance event based on current time
 * - COMPLETED: now >= end_date_time
 * - ONGOING: now >= start_date_time && now < end_date_time
 * - READY: start_date_time - now <= 60 minutes
 * - SCHEDULED: start_date_time - now > 60 minutes
 */
export function determineEventStatus(
  eventStartTimestamp: number,
  eventEndTimestamp: number,
  reminderBufferSeconds: number = 3600,
): "SCHEDULED" | "READY" | "ONGOING" | "COMPLETED" | "CANCELLED" {
  const nowTimestamp = Math.floor(Date.now() / 1000);

  if (nowTimestamp >= eventEndTimestamp) {
    return "COMPLETED";
  }
  if (nowTimestamp >= eventStartTimestamp) {
    return "ONGOING";
  }
  if (eventStartTimestamp - nowTimestamp <= reminderBufferSeconds) {
    return "READY";
  }
  return "SCHEDULED";
}

// ============ Helper to create a maintenance event with notification ============

// Subscribers hear only of maintenances a status page shows: global, or with a monitor that is not hidden.
const pushMaintenanceUpdate = async (
  event: MaintenanceEventRecordDetailed,
  statusMessage: string,
  updateIdSuffix: string,
  subjectPrefix: string,
  siteUrl: string,
  /** The bus event this notification belongs to, so each delivery row points back at it. */
  eventId: string,
): Promise<void> => {
  const [maintenance, monitors] = await Promise.all([
    db.getMaintenanceById(event.maintenance_id),
    db.getMonitorsByMaintenanceId(event.maintenance_id),
  ]);
  if (maintenance?.is_global !== "YES" && monitors.length === 0) return;
  const monitorNames = monitors.map((m) => `${m.monitor_name}(${m.monitor_impact})`).join(", ");
  await subscriberQueue.push(
    maintenanceToVariables(event, monitorNames, statusMessage, updateIdSuffix, subjectPrefix, siteUrl),
    undefined,
    { event_id: eventId, org_id: currentOrgId() },
  );
};

export const CreateMaintenanceEventWithNotification = async (
  maintenance_id: number,
  start_date_time: number,
  end_date_time: number,
  title: string,
  description: string | null,
): Promise<MaintenanceEventRecord> => {
  const siteData = await GetAllSiteData();
  const notificationSettings =
    siteData.globalMaintenanceNotificationSettings || seedSiteData.globalMaintenanceNotificationSettings;
  const leads = resolveLeadTimes(
    (await db.getMaintenanceById(maintenance_id))?.reminder_lead_times,
    notificationSettings,
  );

  const { event, eventId } = await db.withTransaction(async () => {
    const created = await db.createMaintenanceEvent({
      maintenance_id,
      start_date_time,
      end_date_time,
      status: determineEventStatus(start_date_time, end_date_time, readyBufferSeconds(leads)),
      last_reminder_lead: passedLead(leads, start_date_time, GetNowTimestampUTC()),
    });
    // transition_seq 0: the row was born at this status and has not transitioned.
    //
    // `title` and `description` go on the payload because this is the one
    // transition whose notification is rendered from arguments rather than from
    // the maintenance row. Every other site reads `getMaintenanceById`, so a
    // consumer rebuilding the message from the database matches it exactly; this
    // one would match only as long as every caller happened to pass the parent's
    // values. Putting them on the event makes the rehearsal reproduce what was
    // actually rendered instead of what usually equals it.
    const id = await emitMaintenanceTransition("maintenance.scheduled", created, 0, { title, description });
    return { event: created, eventId: id };
  });

  try {
    if (notificationSettings.event_types.created) {
      const siteVars = siteDataToVariables(siteData);
      const siteUrl = siteVars.site_url;
      const eventDetailed: MaintenanceEventRecordDetailed = {
        id: event.id,
        maintenance_id,
        start_date_time,
        end_date_time,
        status: event.status as MaintenanceEventRecordDetailed["status"],
        created_at: new Date(),
        updated_at: new Date(),
        title,
        description,
      };
      await pushMaintenanceUpdate(
        eventDetailed,
        "**has been created**",
        "created",
        "Maintenance Created",
        siteUrl,
        eventId,
      );
    }
  } catch (err) {
    console.error(`Error sending created notification for maintenance event ${event.id}:`, err);
  }

  return event;
};

// ============ Helper to generate upcoming events from RRULE ============

/**
 * Create the next maintenance event from the RRULE, or the event of a one-time maintenance
 */
export const GenerateMaintenanceEvents = async (maintenance: MaintenanceRecord): Promise<MaintenanceEventRecord[]> => {
  const createdEvents: MaintenanceEventRecord[] = [];
  const dtstart = new Date(maintenance.start_date_time * 1000);
  const now = new Date();

  try {
    const next = getOccurrences(maintenance, now, { limit: 1 });
    const isRecentOneTime = dtstart >= addDays(now, -1);
    const occurrences = !isOneTimeRrule(maintenance.rrule) ? next : isRecentOneTime ? [dtstart] : [];

    // Create events for each occurrence
    for (const occurrence of occurrences) {
      const eventStart = Math.floor(occurrence.getTime() / 1000);
      const eventEnd = eventStart + maintenance.duration_seconds;

      // Check if event already exists for this time
      const existing = await db.getMaintenanceEventsByMaintenanceId(maintenance.id);
      const alreadyExists = existing.some((e) => e.start_date_time === eventStart);

      if (!alreadyExists) {
        const event = await CreateMaintenanceEventWithNotification(
          maintenance.id,
          eventStart,
          eventEnd,
          maintenance.title,
          maintenance.description || null,
        );
        createdEvents.push(event);
      }
    }
  } catch (err) {
    console.error("Error generating maintenance events:", err);
  }

  return createdEvents;
};

// ============ Maintenance CRUD ============

const parseTimezone = (timezone: string | null | undefined): string | null => {
  const zone = timezone?.trim() || null;
  if (zone && !isValidTimezone(zone)) {
    throw new Error(`timezone '${zone}' is not a known IANA time zone`);
  }
  return zone;
};

/** The stored form of a lead time list from the caller: null follows the site setting. */
const storedLeadTimes = (minutes: number[] | null | undefined): string | null => {
  if (!minutes || minutes.length === 0) return null;
  const parsed = parseLeadTimeMinutes(minutes);
  if (!parsed.ok) throw new Error(`reminder_lead_times: ${parsed.error}`);
  return serializeLeadTimes(parsed.seconds);
};

const storedNotice = (field: string, value: boolean | null | undefined): "YES" | "NO" | null => {
  const error = noticeBodyError(field, value);
  if (error) throw new Error(error);
  return serializeNotice(value);
};

const assertMaintenanceFields = (data: CreateMaintenanceInput): void => {
  if (!data.title) {
    throw new Error("Title is required");
  }
  if (!data.start_date_time) {
    throw new Error("Start date/time is required");
  }
  if (!data.rrule) {
    throw new Error("RRULE is required");
  }
  if (!data.duration_seconds || data.duration_seconds <= 0) {
    throw new Error("Duration must be greater than 0");
  }
};

export const CreateMaintenance = async (data: CreateMaintenanceInput): Promise<{ maintenance_id: number }> => {
  assertMaintenanceFields(data);
  const timezone = parseTimezone(data.timezone);
  const reminder_lead_times = storedLeadTimes(data.reminder_lead_times);
  const notify_started = storedNotice("notify_started", data.notify_started);
  const notify_ended = storedNotice("notify_ended", data.notify_ended);

  // Create the maintenance record
  const maintenance = await db.createMaintenance({
    title: data.title,
    description: data.description || null,
    start_date_time: data.start_date_time,
    rrule: data.rrule,
    timezone,
    duration_seconds: data.duration_seconds,
    status: "ACTIVE",
    is_global: data.is_global || "YES",
    reminder_lead_times,
    notify_started,
    notify_ended,
  });

  // Add monitors with their status to the maintenance if provided
  if (data.monitors && data.monitors.length > 0) {
    await db.addMonitorsToMaintenanceWithStatus(maintenance.id, data.monitors);
  }

  // Generate initial events
  await GenerateMaintenanceEvents(maintenance);

  return {
    maintenance_id: maintenance.id,
  };
};

export const GetMaintenanceById = async (id: number): Promise<MaintenanceRecord | undefined> => {
  return await db.getMaintenanceById(id);
};

export const GetMaintenanceWithMonitors = async (id: number): Promise<MaintenanceWithMonitors | null> => {
  const maintenance = await db.getMaintenanceById(id);
  if (!maintenance) return null;

  const monitorRecords = await db.getMaintenanceMonitors(id);

  return {
    ...maintenance,
    monitors: monitorRecords.map((m) => ({ monitor_tag: m.monitor_tag, monitor_impact: m.monitor_impact })),
  };
};

export const GetMaintenanceWithEvents = async (
  id: number,
  pastLimit: number = 5,
  daysInPast: number = 7,
): Promise<MaintenanceWithEvents | null> => {
  const maintenance = await db.getMaintenanceById(id);
  if (!maintenance) return null;

  const now = Math.floor(Date.now() / 1000);
  const events = await db.getMaintenanceEventsByMaintenanceIdWithLimits(id, now, pastLimit, daysInPast);
  const monitorRecords = await db.getMaintenanceMonitors(id);

  // Find the next upcoming or current event (events are sorted by start_date_time asc)
  // Find the first event that hasn't ended yet (ongoing or future)
  const upcomingEvent = events.find((e) => e.end_date_time > now);

  return {
    ...maintenance,
    monitors: monitorRecords.map((m) => ({
      monitor_tag: m.monitor_tag,
      monitor_impact: m.monitor_impact,
    })),
    events,
    upcoming_event: upcomingEvent || null,
  };
};

export const GetMaintenancesDashboard = async (data: {
  page: number;
  limit: number;
  filter?: { status?: string };
}): Promise<{ maintenances: MaintenanceWithEvents[]; total: number }> => {
  const filter: MaintenanceFilter = {};
  if (data.filter?.status && data.filter.status !== "ALL") {
    filter.status = data.filter.status as "ACTIVE" | "INACTIVE";
  }

  const maintenances = await db.getMaintenancesPaginated(data.page, data.limit, filter);
  const totalResult = await db.getMaintenancesCount(filter);
  const total = totalResult ? Number(totalResult.count) : 0;

  // Enrich with events and monitors
  const enriched: MaintenanceWithEvents[] = [];
  for (const m of maintenances) {
    const events = await db.getMaintenanceEventsByMaintenanceId(m.id);
    const monitorRecords = await db.getMaintenanceMonitors(m.id);
    const now = Math.floor(Date.now() / 1000);
    // Find the first event that hasn't ended yet (ongoing or future)
    const upcomingEvent = events.find((e) => e.end_date_time > now);
    enriched.push({
      ...m,
      monitors: monitorRecords.map((mr) => ({
        monitor_tag: mr.monitor_tag,
        monitor_impact: mr.monitor_impact,
      })),
      events,
      upcoming_event: upcomingEvent || null,
    });
  }

  return { maintenances: enriched, total };
};

const differs = (next: unknown, current: unknown): boolean => next !== undefined && next !== current;

// A timezone moves the occurrences of a recurring maintenance only: a one-time event keeps its instant
const isScheduleChange = (existing: MaintenanceRecord, update: UpdateMaintenanceInput, isOneTime: boolean): boolean =>
  differs(update.start_date_time, existing.start_date_time) ||
  differs(update.rrule, existing.rrule) ||
  differs(update.duration_seconds, existing.duration_seconds) ||
  (!isOneTime && differs(update.timezone, existing.timezone));

/**
 * The status of an event whose window moved. The scheduler makes every forward transition and sends its
 * notification, so this only steps back: to SCHEDULED while the start is outside the reminder buffer, and to
 * COMPLETED for a window that never started and now lies in the past, where the scheduler would never reach it.
 */
export function rescheduledStatus(
  current: MaintenanceEventRecord["status"],
  start: number,
  end: number,
  now: number,
  reminderBufferSeconds: number,
): MaintenanceEventRecord["status"] {
  if (start - now > reminderBufferSeconds) return "SCHEDULED";
  if (start > now) return current === "READY" ? "READY" : "SCHEDULED";
  if (end <= now && current !== "ONGOING") return "COMPLETED";
  return current;
}

// KENER-158: moved in place, so the event id in every link already sent stays valid
const rescheduleEvent = async (
  event: MaintenanceEventRecord,
  maintenance: MaintenanceRecord,
  start: number,
  end: number,
  now: number,
): Promise<void> => {
  if (event.start_date_time === start && event.end_date_time === end) return;

  const siteData = await GetAllSiteData();
  const notificationSettings =
    siteData.globalMaintenanceNotificationSettings || seedSiteData.globalMaintenanceNotificationSettings;
  const leads = resolveLeadTimes(maintenance.reminder_lead_times, notificationSettings);
  const status = rescheduledStatus(event.status, start, end, now, readyBufferSeconds(leads));
  const title = maintenance.title;
  const description = maintenance.description || null;

  const { moved, eventId } = await db.withTransaction(async () => {
    // Writing the status bumps transition_seq, which gives this move its own idempotency key
    // The moved window is reminded afresh: the leads it has already passed are the ones its notice stands in for
    await db.updateMaintenanceEvent(event.id, {
      start_date_time: start,
      end_date_time: end,
      status,
      last_reminder_lead: passedLead(leads, start, now),
    });
    const row = await db.getMaintenanceEventById(event.id);
    if (!row) {
      throw new Error(`Maintenance event with id ${event.id} does not exist`);
    }
    const id = await emitMaintenanceTransition("maintenance.scheduled", row, row.transition_seq, {
      title,
      description,
      rescheduled: true,
      previous_start_date_time: event.start_date_time,
      previous_end_date_time: event.end_date_time,
    });
    return { moved: row, eventId: id };
  });

  try {
    if (notificationSettings.event_types.created) {
      await pushMaintenanceUpdate(
        { ...moved, title, description },
        "**has been rescheduled**",
        "rescheduled",
        "Maintenance Rescheduled",
        siteDataToVariables(siteData).site_url,
        eventId,
      );
    }
  } catch (err) {
    console.error(`Error sending rescheduled notification for maintenance event ${event.id}:`, err);
  }
};

const replaceUpcomingEvents = async (maintenance: MaintenanceRecord, isOneTime: boolean): Promise<void> => {
  const now = GetNowTimestampUTC();
  const nowDate = new Date(now * 1000);
  const isReplaced = (event: MaintenanceEventRecord): boolean =>
    isOneTime
      ? event.status !== "COMPLETED" && event.status !== "CANCELLED"
      : (event.status === "SCHEDULED" || event.status === "READY") && event.start_date_time > now;

  const events = await db.getMaintenanceEventsByMaintenanceId(maintenance.id);
  const pending = events.filter(isReplaced);
  const keptStarts = new Set(events.filter((event) => !isReplaced(event)).map((event) => event.start_date_time));

  let starts: number[] = [];
  try {
    if (isOneTime) {
      starts = pending.length > 0 ? [maintenance.start_date_time] : [];
    } else {
      // The maintenance scheduler's window, so no moved event lands where the scheduler would not have put one
      const siteData = await GetAllSiteData();
      const leads = resolveLeadTimes(
        maintenance.reminder_lead_times,
        siteData.globalMaintenanceNotificationSettings || seedSiteData.globalMaintenanceNotificationSettings,
      );
      const windowEnd = new Date(nowDate.getTime() + eventWindowSeconds(leads) * 1000);
      const inWindow = getOccurrences(maintenance, nowDate, { to: windowEnd });
      const occurrences = inWindow.length > 0 ? inWindow : getOccurrences(maintenance, nowDate, { limit: 1 });
      starts = occurrences.map((date) => Math.floor(date.getTime() / 1000));
    }
  } catch (err) {
    console.error(`Error computing the new occurrences of maintenance ${maintenance.id}:`, err);
  }

  // An event already at a new start keeps it; the others move onto the open starts in order
  const moves: Array<[MaintenanceEventRecord, number]> = [];
  const open: number[] = [];
  for (const start of starts.filter((start) => !keptStarts.has(start))) {
    const index = pending.findIndex((event) => event.start_date_time === start);
    if (index >= 0) moves.push([pending.splice(index, 1)[0], start]);
    else open.push(start);
  }
  for (const start of open) {
    const event = pending.shift();
    if (!event) break;
    moves.push([event, start]);
  }

  for (const [event, start] of moves) {
    await rescheduleEvent(event, maintenance, start, start + maintenance.duration_seconds, now);
  }
  for (const event of pending) {
    await db.deleteMaintenanceEvent(event.id);
  }
  await GenerateMaintenanceEvents(maintenance);
};

/** A lead added to an event already inside it must not remind at once, so it counts as passed. */
const markPassedLeads = async (maintenance: MaintenanceRecord): Promise<void> => {
  const siteData = await GetAllSiteData();
  const leads = resolveLeadTimes(
    maintenance.reminder_lead_times,
    siteData.globalMaintenanceNotificationSettings || seedSiteData.globalMaintenanceNotificationSettings,
  );
  const now = GetNowTimestampUTC();

  for (const event of await db.getMaintenanceEventsByMaintenanceId(maintenance.id)) {
    if (event.status !== "SCHEDULED") continue;
    const passed = passedLead(leads, event.start_date_time, now);
    if (passed !== null && passed < (event.last_reminder_lead ?? Infinity)) {
      await db.updateMaintenanceEvent(event.id, { last_reminder_lead: passed });
    }
  }
};

export const UpdateMaintenance = async (id: number, data: UpdateMaintenanceInput): Promise<number> => {
  const existing = await db.getMaintenanceById(id);
  if (!existing) {
    throw new Error(`Maintenance with id ${id} does not exist`);
  }

  // Extract monitors separately as it's not part of the record
  const {
    monitors,
    reminder_lead_times: leadTimesInput,
    notify_started: notifyStarted,
    notify_ended: notifyEnded,
    ...updateData
  } = data;
  if (data.timezone !== undefined) {
    updateData.timezone = parseTimezone(data.timezone);
  }
  const record: Partial<MaintenanceRecordInsert> = { ...updateData };
  if (leadTimesInput !== undefined) {
    record.reminder_lead_times = storedLeadTimes(leadTimesInput);
  }
  if (notifyStarted !== undefined) {
    record.notify_started = storedNotice("notify_started", notifyStarted);
  }
  if (notifyEnded !== undefined) {
    record.notify_ended = storedNotice("notify_ended", notifyEnded);
  }

  const isOneTime = isOneTimeRrule(data.rrule ?? existing.rrule);
  const scheduleChanged = isScheduleChange(existing, updateData, isOneTime);

  // Update the maintenance record
  const result = await db.withTransaction(async () => {
    const updatedRows = await db.updateMaintenance(id, record);
    await emit({
      org_id: currentOrgId(),
      type: "maintenance.updated",
      aggregate_id: id,
      payload: { maintenance_id: id, schedule_changed: scheduleChanged },
      // A shallow before/after over the fields the caller actually sent, so the
      // event says what changed rather than restating the whole record.
      diff: maintenanceDiff(existing, record),
    });
    return updatedRows;
  });

  // Update monitors if provided
  if (monitors !== undefined) {
    await db.removeAllMonitorsFromMaintenance(id);
    if (monitors.length > 0) {
      await db.addMonitorsToMaintenanceWithStatus(id, monitors);
    }
  }

  const updated = await db.getMaintenanceById(id);
  if (updated && differs(record.reminder_lead_times, existing.reminder_lead_times)) {
    await markPassedLeads(updated);
  }
  if (scheduleChanged && updated) {
    await replaceUpcomingEvents(updated, isOneTime);
  }

  return result;
};

export const DeleteMaintenance = async (id: number): Promise<number> => {
  const existing = await db.getMaintenanceById(id);
  if (!existing) {
    throw new Error(`Maintenance with id ${id} does not exist`);
  }

  return await db.withTransaction(async () => {
    // Emitted before the delete so the payload can still describe what went. A
    // consumer that only learns an id has to explain a gap to somebody later.
    await emit({
      org_id: currentOrgId(),
      type: "maintenance.deleted",
      aggregate_id: id,
      payload: { maintenance_id: id, title: existing.title, status: existing.status },
    });
    return await db.deleteMaintenance(id);
  });
};

// ============ Maintenance Events CRUD ============

export const CreateMaintenanceEvent = async (data: CreateMaintenanceEventInput): Promise<MaintenanceEventRecord> => {
  // Validate maintenance exists
  const maintenance = await db.getMaintenanceById(data.maintenance_id);
  if (!maintenance) {
    throw new Error(`Maintenance with id ${data.maintenance_id} does not exist`);
  }

  // Validate times
  if (data.end_date_time <= data.start_date_time) {
    throw new Error("End date/time must be after start date/time");
  }

  const siteData = await GetAllSiteData();
  const notificationSettings =
    siteData.globalMaintenanceNotificationSettings || seedSiteData.globalMaintenanceNotificationSettings;
  const leads = resolveLeadTimes(maintenance.reminder_lead_times, notificationSettings);

  return await db.withTransaction(async () => {
    const event = await db.createMaintenanceEvent({
      maintenance_id: data.maintenance_id,
      start_date_time: data.start_date_time,
      end_date_time: data.end_date_time,
      status: determineEventStatus(data.start_date_time, data.end_date_time, readyBufferSeconds(leads)),
      last_reminder_lead: passedLead(leads, data.start_date_time, GetNowTimestampUTC()),
    });
    await emitMaintenanceTransition("maintenance.scheduled", event, 0, { title: maintenance.title });
    return event;
  });
};

export const GetMaintenanceEventById = async (id: number): Promise<MaintenanceEventRecord | null> => {
  const event = await db.getMaintenanceEventById(id);
  if (!event) return null;
  return event;
};

export const GetMaintenanceEventsByMaintenanceId = async (
  maintenance_id: number,
): Promise<MaintenanceEventRecord[]> => {
  return await db.getMaintenanceEventsByMaintenanceId(maintenance_id);
};

export const UpdateMaintenanceEvent = async (
  id: number,
  data: Partial<MaintenanceEventRecordInsert>,
): Promise<number> => {
  const existing = await db.getMaintenanceEventById(id);
  if (!existing) {
    throw new Error(`Maintenance event with id ${id} does not exist`);
  }

  // Validate times if both provided
  const startTime = data.start_date_time || existing.start_date_time;
  const endTime = data.end_date_time || existing.end_date_time;
  if (endTime <= startTime) {
    throw new Error("End date/time must be after start date/time");
  }

  // Only the window: a status goes through UpdateMaintenanceEventStatus, which notifies
  const window = { start_date_time: startTime, end_date_time: endTime };
  if (existing.status === GC.COMPLETED || existing.status === GC.CANCELLED) {
    return await db.updateMaintenanceEvent(id, window);
  }

  // KENER-158: extending or shortening one occurrence moves it like a schedule edit does
  const maintenance = await db.getMaintenanceById(existing.maintenance_id);
  if (!maintenance) {
    throw new Error(`Maintenance with id ${existing.maintenance_id} does not exist`);
  }
  await rescheduleEvent(existing, maintenance, startTime, endTime, GetNowTimestampUTC());
  return 1;
};

/**
 * Manually transition a maintenance event to a terminal status.
 * Allowed transitions: ONGOING → COMPLETED, SCHEDULED/READY/ONGOING → CANCELLED.
 * An event that already started has its end_date_time moved to the moment it was
 * ended (the record reflects what actually happened); an event that never started
 * keeps its planned window. See docs/adr/0006-manual-maintenance-event-transitions.md
 */
export const UpdateMaintenanceEventStatus = async (id: number, status: string): Promise<MaintenanceEventRecord> => {
  if (status !== GC.COMPLETED && status !== GC.CANCELLED) {
    throw new Error(`Invalid status: ${status}. Allowed values are ${GC.COMPLETED} and ${GC.CANCELLED}`);
  }
  const targetStatus = status as "COMPLETED" | "CANCELLED";

  const existing = await db.getMaintenanceEventById(id);
  if (!existing) {
    throw new Error(`Maintenance event with id ${id} does not exist`);
  }

  const allowedFrom: string[] = targetStatus === GC.COMPLETED ? [GC.ONGOING] : [GC.SCHEDULED, GC.READY, GC.ONGOING];
  if (!allowedFrom.includes(existing.status)) {
    throw new Error(`Cannot transition event from ${existing.status} to ${targetStatus}`);
  }

  // The status write and the event are one transaction: before the outbox, a
  // crash between updating the status and pushing the notification lost the
  // notification with no trace. Now either both land or neither does.
  const { updated, eventId } = await db.withTransaction(async () => {
    if (existing.status === GC.ONGOING) {
      // Ended now, but never before its first minute nor after its planned end
      const endDateTime = Math.min(
        existing.end_date_time,
        Math.max(GetMinuteStartNowTimestampUTC(), existing.start_date_time + 60),
      );
      await db.updateMaintenanceEvent(id, { status: targetStatus, end_date_time: endDateTime });
    } else {
      await db.updateMaintenanceEventStatus(id, targetStatus);
    }

    const row = await db.getMaintenanceEventById(id);
    if (!row) {
      throw new Error(`Maintenance event with id ${id} does not exist`);
    }

    const id2 = await emitMaintenanceTransition(
      targetStatus === GC.COMPLETED ? "maintenance.completed" : "maintenance.cancelled",
      row,
      row.transition_seq,
      { previous_status: existing.status },
    );
    return { updated: row, eventId: id2 };
  });

  try {
    const siteData = await GetAllSiteData();
    const notificationSettings =
      siteData.globalMaintenanceNotificationSettings || seedSiteData.globalMaintenanceNotificationSettings;
    const maintenance = await db.getMaintenanceById(updated.maintenance_id);
    if (sendsNotice(maintenance?.notify_ended, notificationSettings.event_types.ended)) {
      const siteVars = siteDataToVariables(siteData);
      const siteUrl = siteVars.site_url;
      const eventDetailed: MaintenanceEventRecordDetailed = {
        ...updated,
        title: maintenance?.title || "",
        description: maintenance?.description || null,
      };
      await pushMaintenanceUpdate(
        eventDetailed,
        targetStatus === GC.COMPLETED ? "**has been completed**" : "**has been cancelled**",
        targetStatus === GC.COMPLETED ? "completed" : "cancelled",
        targetStatus === GC.COMPLETED ? "Maintenance Completed" : "Maintenance Cancelled",
        siteUrl,
        eventId,
      );
    }
  } catch (err) {
    console.error(`Error sending ${targetStatus} notification for maintenance event ${id}:`, err);
  }

  return updated;
};

/**
 * Deletes one occurrence.
 *
 * Note this is the *explicit* delete only. `UpdateMaintenance` moves upcoming
 * occurrences in place on a schedule change and drops the ones the new schedule
 * has no room for straight through `db.deleteMaintenanceEvent`, which emits
 * nothing. That is deliberate: a reschedule is one `maintenance.updated` plus a
 * `maintenance.scheduled` per moved occurrence, not a burst of deletes
 * describing an intermediate state that never existed to anyone outside it.
 */
export const DeleteMaintenanceEvent = async (id: number): Promise<number> => {
  const existing = await db.getMaintenanceEventById(id);
  if (!existing) {
    throw new Error(`Maintenance event with id ${id} does not exist`);
  }

  return await db.withTransaction(async () => {
    await emit({
      org_id: currentOrgId(),
      type: "maintenance.deleted",
      // Overridden: this deletes one occurrence, not the maintenance it belongs
      // to, and a consumer must not confuse the two.
      aggregate_type: "maintenance_event",
      aggregate_id: id,
      payload: {
        maintenance_event_id: id,
        maintenance_id: existing.maintenance_id,
        start_date_time: existing.start_date_time,
        end_date_time: existing.end_date_time,
        status: existing.status,
      },
    });
    return await db.deleteMaintenanceEvent(id);
  });
};

// ============ Maintenance Updates (KENER-160) ============

/** The occurrence an update belongs to, refused when it is not this maintenance's. */
const occurrenceOf = async (maintenanceId: number, eventId: number): Promise<MaintenanceEventRecord> => {
  const event = await db.getMaintenanceEventById(eventId);
  if (!event || event.maintenance_id !== maintenanceId) {
    throw new Error(`Maintenance event with id ${eventId} does not exist for this maintenance`);
  }
  return event;
};

/** The update, refused when it is not this occurrence's. */
const updateOf = async (eventId: number, updateId: number): Promise<MaintenanceUpdateRecord> => {
  const update = await db.getMaintenanceUpdateById(updateId);
  if (!update || update.maintenance_event_id !== eventId) {
    throw new Error(`Maintenance update with id ${updateId} does not exist for this event`);
  }
  return update;
};

export const GetMaintenanceUpdates = async (eventId: number): Promise<MaintenanceUpdateRecord[]> =>
  await db.getMaintenanceUpdatesByEventId(eventId);

// The legacy sender's half of a post. Every post mails, so there is no gate here
// (operator, 2026-12-01); only the status page visibility rule applies.
const pushMaintenanceUpdatePost = async (
  event: MaintenanceEventRecord,
  update: MaintenanceUpdateRecord,
  eventId: string,
): Promise<void> => {
  try {
    const [maintenance, monitors] = await Promise.all([
      db.getMaintenanceById(event.maintenance_id),
      db.getMonitorsByMaintenanceId(event.maintenance_id),
    ]);
    if (!maintenance || (maintenance.is_global !== "YES" && monitors.length === 0)) return;
    const monitorNames = monitors.map((m) => `${m.monitor_name}(${m.monitor_impact})`).join(", ");
    const siteUrl = siteDataToVariables(await GetAllSiteData()).site_url;
    const detailed = { ...event, title: maintenance.title, description: maintenance.description };
    await subscriberQueue.push(
      maintenanceUpdateToVariables(detailed, update.update_text, update.id, monitorNames, siteUrl),
      { deduplication: { id: `subscriber-maintenance-update-${update.id}` } },
      { event_id: eventId, org_id: currentOrgId() },
    );
  } catch (err) {
    console.error(`Error sending subscriber notification for maintenance update ${update.id}:`, err);
  }
};

export const PostMaintenanceUpdate = async (
  maintenanceId: number,
  eventId: number,
  updateText: string,
): Promise<MaintenanceUpdateRecord> => {
  const event = await occurrenceOf(maintenanceId, eventId);
  const text = updateText.trim();
  if (text.length === 0) {
    throw new Error("update_text is required and must be a non-empty string");
  }
  const postedAt = GetNowTimestampUTC();

  return await db.withTransaction(async () => {
    const update = await db.createMaintenanceUpdate({
      maintenance_id: maintenanceId,
      maintenance_event_id: eventId,
      update_text: text,
      event_status: event.status,
      posted_at: postedAt,
    });
    const { event_id } = await emit({
      org_id: currentOrgId(),
      type: "maintenance.update_posted",
      aggregate_id: update.id,
      idempotency_key: `maintenance.update_posted:${update.id}`,
      payload: {
        maintenance_update_id: update.id,
        maintenance_event_id: eventId,
        maintenance_id: maintenanceId,
        update_text: text,
        event_status: event.status,
        posted_at: postedAt,
      },
    });
    // After the commit: a worker picking the job up first would read no update.
    afterCommit(() => pushMaintenanceUpdatePost(event, update, event_id));
    return update;
  });
};

/** Edits the text. Silent: no event and no mail (KENER-160 question 4). */
export const EditMaintenanceUpdate = async (
  maintenanceId: number,
  eventId: number,
  updateId: number,
  updateText: string,
): Promise<MaintenanceUpdateRecord> => {
  await occurrenceOf(maintenanceId, eventId);
  await updateOf(eventId, updateId);
  const text = updateText.trim();
  if (text.length === 0) {
    throw new Error("update_text is required and must be a non-empty string");
  }
  await db.updateMaintenanceUpdate(updateId, { update_text: text });
  return (await db.getMaintenanceUpdateById(updateId))!;
};

/** Removes a post. Silent, like an edit. */
export const DeleteMaintenanceUpdate = async (
  maintenanceId: number,
  eventId: number,
  updateId: number,
): Promise<number> => {
  await occurrenceOf(maintenanceId, eventId);
  await updateOf(eventId, updateId);
  return await db.deleteMaintenanceUpdate(updateId);
};

// ============ Maintenance Monitors ============

export const AddMonitorToMaintenance = async (maintenance_id: number, monitor_tag: string): Promise<void> => {
  const maintenance = await db.getMaintenanceById(maintenance_id);
  if (!maintenance) {
    throw new Error(`Maintenance with id ${maintenance_id} does not exist`);
  }

  // Verify monitor exists
  const monitor = await db.getMonitorByTag(monitor_tag);
  if (!monitor) {
    throw new Error(`Monitor with tag ${monitor_tag} does not exist`);
  }

  await db.addMonitorToMaintenance({ maintenance_id, monitor_tag });
};

export const RemoveMonitorFromMaintenance = async (maintenance_id: number, monitor_tag: string): Promise<number> => {
  const maintenance = await db.getMaintenanceById(maintenance_id);
  if (!maintenance) {
    throw new Error(`Maintenance with id ${maintenance_id} does not exist`);
  }

  return await db.removeMonitorFromMaintenance(maintenance_id, monitor_tag);
};

export const GetMaintenanceMonitors = async (
  maintenance_id: number,
): Promise<Array<{ monitor_tag: string; monitor_impact: string }>> => {
  const records = await db.getMaintenanceMonitors(maintenance_id);
  return records.map((r) => ({ monitor_tag: r.monitor_tag, monitor_impact: r.monitor_impact }));
};

export const UpdateMaintenanceMonitorImpact = async (
  maintenance_id: number,
  monitor_tag: string,
  monitor_impact: "UP" | "DOWN" | "DEGRADED" | "MAINTENANCE",
): Promise<number> => {
  const maintenance = await db.getMaintenanceById(maintenance_id);
  if (!maintenance) {
    throw new Error(`Maintenance with id ${maintenance_id} does not exist`);
  }

  // Verify monitor is attached to this maintenance
  const monitors = await db.getMaintenanceMonitors(maintenance_id);
  const monitorExists = monitors.some((m) => m.monitor_tag === monitor_tag);
  if (!monitorExists) {
    throw new Error(`Monitor ${monitor_tag} is not attached to maintenance ${maintenance_id}`);
  }

  return await db.updateMonitorImpactInMaintenanceMonitors(maintenance_id, monitor_tag, monitor_impact);
};

// ============ Status Page Queries ============

export const GetActiveMaintenancesForStatusPage = async (
  start: number,
  end: number,
): Promise<MaintenanceEventRecord[]> => {
  // Get events in the time range
  const events = await db.getActiveMaintenanceEvents(start, end);
  return events;
};

export const GetMaintenanceEventsForMonitor = async (
  monitor_tag: string,
  start: number,
  end: number,
): Promise<MaintenanceEventRecord[]> => {
  return await db.getMaintenanceEventsForMonitor(monitor_tag, start, end);
};

// ============ Helper to check if RRULE is one-time ============
export const isOneTimeRrule = (rrule: string): boolean => {
  // One-time RRULEs typically have COUNT=1
  return rrule.includes("COUNT=1");
};

// ============ Helper to format duration ============
export const formatDurationSeconds = (seconds: number): string => {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (mins === 0) return `${hours}h`;
  return `${hours}h ${mins}m`;
};

// ============ Scheduled Status Updates ============

/**
 * Update maintenance event statuses based on current time:
 * 1. SCHEDULED events starting within the reminder buffer → READY
 * 2. READY events where current time is within start/end → ONGOING
 * 3. ONGOING events where end_date_time has passed → COMPLETED
 */
export const UpdateMaintenanceEventStatuses = async (): Promise<void> => {
  const currentTimestamp = GetMinuteStartNowTimestampUTC();
  const siteData = await GetAllSiteData();
  const siteVars = siteDataToVariables(siteData);
  const siteUrl = siteVars.site_url;
  //get global maintenance notification settings
  const notificationSettings =
    siteData.globalMaintenanceNotificationSettings || seedSiteData.globalMaintenanceNotificationSettings;

  try {
    // 1. Remind about SCHEDULED events at each of their lead times; the smallest lead also marks READY
    const upcoming = await db.getScheduledEventsStartingSoon(currentTimestamp, MAX_LEAD_SECONDS);
    for (const event of upcoming) {
      const leads = resolveLeadTimes(event.reminder_lead_times, notificationSettings);
      const due = dueReminder(leads, event.last_reminder_lead ?? null, event.start_date_time, currentTimestamp);
      if (!due) continue;

      // Status and event together; the subscriber push stays outside, because a
      // job enqueued inside a transaction can be picked up before it commits.
      const reminderEventId = await db.withTransaction(async () => {
        if (due.final) {
          const seq = await db.updateMaintenanceEventStatus(event.id, GC.READY);
          await db.updateMaintenanceEvent(event.id, { last_reminder_lead: due.lead });
          return await emitMaintenanceTransition("maintenance.reminder", { ...event, status: "READY" }, seq, {
            previous_status: event.status,
            lead_seconds: due.lead,
          });
        }
        // Earlier lead: the status stays, so the key carries the lead to keep each reminder its own event
        await db.updateMaintenanceEvent(event.id, { last_reminder_lead: due.lead });
        return await emitMaintenanceTransition(
          "maintenance.reminder",
          event,
          event.transition_seq ?? 0,
          { previous_status: event.status, lead_seconds: due.lead },
          `lead${due.lead}`,
        );
      });
      console.log(
        `Maintenance event ${event.id} reminded at ${due.lead}s before its start${due.final ? " and marked as READY" : ""} (starts at ${event.start_date_time})`,
      );
      const timeUntilStart = formatDistanceStrict(
        new Date(event.start_date_time * 1000),
        new Date(currentTimestamp * 1000),
      );
      if (notificationSettings.event_types.reminder) {
        await pushMaintenanceUpdate(
          event,
          `**is starting in ${timeUntilStart}**`,
          due.final ? "starting_soon" : `starting_soon_${due.lead}`,
          "Maintenance Starting Soon",
          siteUrl,
          reminderEventId,
        );
      }
    }

    // 2. Catch-up: SCHEDULED events that missed the READY window and already started → ONGOING
    const scheduledStartedEvents = await db.getScheduledEventsAlreadyStarted(currentTimestamp);
    for (const event of scheduledStartedEvents) {
      const catchUpEventId = await db.withTransaction(async () => {
        const seq = await db.updateMaintenanceEventStatus(event.id, GC.ONGOING);
        return await emitMaintenanceTransition("maintenance.started", { ...event, status: "ONGOING" }, seq, {
          previous_status: event.status,
          // Recorded because it means the READY window was missed, which is the
          // signature of a scheduler that was down or a clock that jumped.
          catch_up: true,
        });
      });
      console.log(`Maintenance event ${event.id} marked as ONGOING (catch-up from SCHEDULED)`);
      if (sendsNotice(event.notify_started, notificationSettings.event_types.started)) {
        await pushMaintenanceUpdate(
          event,
          "**is now in progress**",
          "ongoing",
          "Maintenance In Progress",
          siteUrl,
          catchUpEventId,
        );
      }
    }

    // 3. Mark READY events that are now in progress as ONGOING
    const readyEvents = await db.getReadyEventsInProgress(currentTimestamp);
    for (const event of readyEvents) {
      const startedEventId = await db.withTransaction(async () => {
        const seq = await db.updateMaintenanceEventStatus(event.id, GC.ONGOING);
        return await emitMaintenanceTransition("maintenance.started", { ...event, status: "ONGOING" }, seq, {
          previous_status: event.status,
          catch_up: false,
        });
      });
      console.log(`Maintenance event ${event.id} marked as ONGOING`);
      if (sendsNotice(event.notify_started, notificationSettings.event_types.started)) {
        await pushMaintenanceUpdate(
          event,
          "**is now in progress**",
          "ongoing",
          "Maintenance In Progress",
          siteUrl,
          startedEventId,
        );
      }
    }

    // 4. Mark ONGOING events that have ended as COMPLETED
    const ongoingEvents = await db.getOngoingEventsCompleted(currentTimestamp);
    for (const event of ongoingEvents) {
      const completedEventId = await db.withTransaction(async () => {
        const seq = await db.updateMaintenanceEventStatus(event.id, GC.COMPLETED);
        return await emitMaintenanceTransition("maintenance.completed", { ...event, status: "COMPLETED" }, seq, {
          previous_status: event.status,
        });
      });
      console.log(`Maintenance event ${event.id} marked as COMPLETED`);
      if (sendsNotice(event.notify_ended, notificationSettings.event_types.ended)) {
        await pushMaintenanceUpdate(
          event,
          "**has been completed**",
          "completed",
          "Maintenance Completed",
          siteUrl,
          completedEventId,
        );
      }
    }
  } catch (error) {
    console.error("Error updating maintenance event statuses:", error);
  }
};

import type { MaintenanceEventRecordDetailed, MonitorAlertConfigRecord, MonitorAlertV2Record } from "../types/db";
import type { AlertVariableMap, SiteDataForNotification, SubscriptionVariableMap } from "./types.js";
import GC from "../../global-constants.js";
import type { SiteDataTransformed } from "../controllers/siteDataController.js";
<<<<<<< HEAD
import { formatInTimeZone } from "date-fns-tz";
import mdToHTML from "../..//marked.js";
=======
>>>>>>> c9d5a27a6e2ef23e8fa1312301d6505d8d23f511
import serverResolver from "../resolver.js";
import { GetNowTimestampUTC, parseDbTimestamp } from "../tool.js";
import { isValidTimezone } from "../../maintenanceOccurrences.js";

export function alertToVariables(
  config: MonitorAlertConfigRecord,
  alert: MonitorAlertV2Record,
  siteVars: SiteDataForNotification,
  monitorTag?: string,
): AlertVariableMap {
  const createdAtDate = parseDbTimestamp(alert.created_at);
  const effectiveMonitorTag = monitorTag || config.monitor_tag || "unknown";

  return {
    alert_id: alert.id,
    alert_name: effectiveMonitorTag,
    alert_for: config.alert_for,
    alert_value: config.alert_value,
    alert_status: alert.alert_status,
    alert_severity: config.severity,
    alert_message: config.alert_description || "",
    alert_source: GC.ALERT,
    alert_timestamp: createdAtDate.toISOString(),
    alert_cta_url: siteVars.site_url + "monitors/" + effectiveMonitorTag,
    alert_cta_text: "Open Alert Details",
    alert_incident_id: alert.incident_id ? alert.incident_id : undefined,
    alert_incident_url: alert.incident_id ? siteVars.site_url + "incidents/" + alert.incident_id : undefined,
    alert_failure_threshold: config.failure_threshold,
    alert_success_threshold: config.success_threshold,
    is_resolved: alert.alert_status === GC.RESOLVED,
    is_triggered: alert.alert_status === GC.TRIGGERED,
  };
}

export function siteDataToVariables(siteData: SiteDataTransformed): SiteDataForNotification {
  const siteURL = (siteData.siteURL || "").replace(/\/+$/, "");
  return {
    site_url: siteURL + serverResolver("/"),
    site_name: siteData.siteName || "",
    site_logo_url: siteURL + serverResolver(siteData.logo || ""),
    colors_up: siteData.colors.UP,
    colors_down: siteData.colors.DOWN,
    colors_degraded: siteData.colors.DEGRADED,
    colors_maintenance: siteData.colors.MAINTENANCE,
  };
}

<<<<<<< HEAD
/**
 * D5. The maintenance window as it appears in a notification.
 *
 * **Times are rendered in UTC and say so.** They used to use date-fns `format`,
 * which renders in whatever zone the host is in, and printed no zone at all. The
 * result was the bug this fixes: the worker forces `TZ=UTC` so the mail said
 * "2:00 PM", while the page renders in the reader's own zone and said "4:00 PM"
 * to someone in Berlin, with neither surface stating which zone it meant. Two
 * unlabelled numbers for one instant is indistinguishable from a wrong time.
 *
 * A mail has no reader to detect a zone from, so it needs a fixed one, and the
 * only defensible fixed choice is the one the timestamps are already stored in.
 * `formatInTimeZone` also removes the dependency on the ambient `TZ`, which
 * `startup.ts` happens to set for this process and not for the web one.
 *
 * The RSS feed already did this correctly via `toUTCString`; this brings the
 * mail in line with it.
 */
=======
export interface MaintenanceFormatOptions {
  timezone?: string | null;
  locale?: string | null;
  now?: number;
}

const maintenanceEventFlags: Record<string, keyof SubscriptionVariableMap> = {
  created: "is_maintenance_created",
  starting_soon: "is_maintenance_reminder",
  ongoing: "is_maintenance_started",
  completed: "is_maintenance_completed",
  cancelled: "is_maintenance_cancelled",
};

export function resolveMaintenanceTimezone(timezone: unknown): string {
  return typeof timezone === "string" && timezone !== "" && isValidTimezone(timezone) ? timezone : "UTC";
}

export function resolveMaintenanceLocale(locale: unknown): string {
  if (typeof locale !== "string" || locale === "") return "en-US";
  // Kener names its Danish locale file dk, but the language tag that Intl knows is da.
  const tag = locale === "dk" ? "da" : locale;
  try {
    return Intl.DateTimeFormat.supportedLocalesOf([tag]).length > 0 ? tag : "en-US";
  } catch {
    return "en-US";
  }
}

export function formatMaintenanceTime(timestamp: number, timezone?: string | null, locale?: string | null): string {
  const timeZone = resolveMaintenanceTimezone(timezone);
  const format = new Intl.DateTimeFormat(resolveMaintenanceLocale(locale), {
    timeZone,
    dateStyle: "medium",
    timeStyle: "medium",
  });
  const date = new Date(timestamp * 1000);
  const formatted = `${format.format(date)} ${timeZone}`;
  if (timeZone === "UTC") return formatted;
  const offset = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" })
    .formatToParts(date)
    .find((part) => part.type === "timeZoneName")?.value;
  return offset ? `${formatted} (${offset.replace(/^GMT/, "UTC")})` : formatted;
}

export function maintenanceFormatOptions(siteData: SiteDataTransformed): MaintenanceFormatOptions {
  return {
    timezone: siteData.globalMaintenanceNotificationSettings?.timezone,
    locale: siteData.i18n?.defaultLocale,
  };
}

>>>>>>> c9d5a27a6e2ef23e8fa1312301d6505d8d23f511
function formatMaintenanceMarkdown(
  monitorNames: string,
  event: MaintenanceEventRecordDetailed,
  statusMessage: string,
  timezone: string,
): string {
<<<<<<< HEAD
  // The quoted 'UTC' is a literal, not a format token, so the label cannot drift
  // away from the zone actually used above it.
  const dateFormat = "PPpp 'UTC'";
=======
  // Pin to UTC: the server timezone is not the reader's, so say which zone the time is in.
  // Intl with timeZone:"UTC" ignores the host zone, so it is correct even on a DST server
  // (formatInTimeZone goes through host-local date setters and can shift the spring-forward hour).
  const fmt = (ts: number) => formatMaintenanceTime(ts, timezone, "en-US");
>>>>>>> c9d5a27a6e2ef23e8fa1312301d6505d8d23f511
  let update = `Maintenance **${event.title}** ${statusMessage}\n\n`;
  if (!!event.description) {
    update = update + `${event.description}\n\n`;
  }

  update = update + `| Setting | Value |\n`;
  update = update + `| :--- | :--- |\n`;
  update = update + `| **Monitors** | ${monitorNames} |\n`;
<<<<<<< HEAD
  update = update + `| **Start Time** | ${formatInTimeZone(event.start_date_time * 1000, "UTC", dateFormat)} |\n`;
  update = update + `| **End Time** | ${formatInTimeZone(event.end_date_time * 1000, "UTC", dateFormat)} |\n`;
  return mdToHTML(update);
=======
  update = update + `| **Start Time** | ${fmt(event.start_date_time)} |\n`;
  update = update + `| **End Time** | ${fmt(event.end_date_time)} |\n`;
  return update;
}

export type MaintenanceDetailsVariables = Required<
  Pick<
    SubscriptionVariableMap,
    | "maintenance_title"
    | "maintenance_description"
    | "maintenance_monitors"
    | "maintenance_start"
    | "maintenance_end"
    | "maintenance_timezone"
  >
>;

export function maintenanceDetailsToVariables(
  event: Pick<MaintenanceEventRecordDetailed, "title" | "description" | "start_date_time" | "end_date_time">,
  monitorNames: string,
  options: MaintenanceFormatOptions = {},
): MaintenanceDetailsVariables {
  const timezone = resolveMaintenanceTimezone(options.timezone);
  return {
    maintenance_title: event.title,
    maintenance_description: event.description || "",
    maintenance_monitors: monitorNames,
    maintenance_start: formatMaintenanceTime(event.start_date_time, timezone, options.locale),
    maintenance_end: formatMaintenanceTime(event.end_date_time, timezone, options.locale),
    maintenance_timezone: timezone,
  };
>>>>>>> c9d5a27a6e2ef23e8fa1312301d6505d8d23f511
}

export function maintenanceToVariables(
  event: MaintenanceEventRecordDetailed,
  monitorNames: string,
  statusMessage: string,
  updateIdSuffix: string,
  subjectPrefix: string,
  siteUrl: string = "",
  options: MaintenanceFormatOptions = {},
): SubscriptionVariableMap {
  const details = maintenanceDetailsToVariables(event, monitorNames, options);
  const template = formatMaintenanceMarkdown(monitorNames, event, statusMessage, details.maintenance_timezone);
  const variables: SubscriptionVariableMap = {
    title: `${subjectPrefix}: ${event.title}`,
    event_type: "maintenances",
<<<<<<< HEAD
    // The public route reads its id as an event id unless told otherwise
=======
>>>>>>> c9d5a27a6e2ef23e8fa1312301d6505d8d23f511
    cta_url: siteUrl + "maintenances/" + event.id,
    cta_text: "View Maintenance Details",
    update_id: `maintenance_${event.id}_${updateIdSuffix}`,
    update_subject: `${subjectPrefix}: ${event.title}`,
    update_text: template,
    is_maintenance: true,
    ...details,
  };
  const flag = maintenanceEventFlags[updateIdSuffix];
  if (flag) {
    Object.assign(variables, { [flag]: true });
  }
  if (updateIdSuffix === "starting_soon") {
    const now = options.now ?? GetNowTimestampUTC();
    variables.maintenance_starts_in_minutes = Math.max(0, Math.round((event.start_date_time - now) / 60));
  }
  return variables;
}

/**
 * The mail for a progress post on one maintenance occurrence (KENER-160): the
 * post takes the place of the description, above the usual window table. One
 * function for the legacy push and the subscribers consumer, so the two cannot
 * drift apart.
 */
export function maintenanceUpdateToVariables(
  event: MaintenanceEventRecordDetailed,
  updateText: string,
  updateId: number,
  monitorNames: string,
  siteUrl: string = "",
): SubscriptionVariableMap {
  return maintenanceToVariables(
    { ...event, description: updateText },
    monitorNames,
    "**has an update**",
    `update_${updateId}`,
    "Maintenance Update",
    siteUrl,
  );
}

/**
 * Error text for a failed send. A failed fetch() throws TypeError("fetch failed") and buries
 * the real reason under `cause` (undici nests it two deep for a refused proxy tunnel:
 * "Request was cancelled." -> "Proxy response (403) !== 200 when HTTP Tunneling"). Without
 * this the trigger test only ever says "fetch failed".
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  let innermost = "";
  for (let c: unknown = error.cause; c !== undefined && c !== null; c = c instanceof Error ? c.cause : undefined) {
    if (c instanceof Error) innermost = c.message;
    else if (typeof c === "string") innermost = c;
  }
  return innermost && innermost !== error.message ? `${error.message}: ${innermost}` : error.message;
}

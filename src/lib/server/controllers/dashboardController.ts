import db from "../db/db.js";
import { GetMinuteStartNowTimestampUTC, BeginningOfMinute, BeginningOfDay } from "../tool.js";
import { GetPageByPathWithMonitors, GetLatestMonitoringDataAllActive } from "./controller.js";
<<<<<<< HEAD
import { GetMonitorsParsed } from "./monitorsController.js";
import { getPageStatus, type LatestStatus, type PageStatus } from "../incidents/pageStatus.js";
import { publicSloSurfacesFor, type PublicSlo } from "../services/sloPublic.js";
import { ResolveGroupMemberDisplay } from "../../clientTools";
=======
import { GetMonitors, GetMonitorsParsed } from "./monitorsController.js";
import { GroupMembersForViewer, MemberTags } from "../groupMembers.js";
import {
  GetStatusSummary,
  GetStatusBgColor,
  ResolveGroupMemberDisplay,
  ResolveMonitorLatencyDisplay,
} from "../../clientTools";
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174

import type {
  IncidentRecord,
  IncidentCommentRecord,
  IncidentForMonitorListWithComments,
  MaintenanceEventsMonitorList,
  PageRecordTyped,
  TimestampStatusCount,
  PageSettingsType,
  IncidentMonitorDetailRecord,
} from "../types/db.js";
import type { GroupMemberDisplay, GroupMonitorTypeData } from "../types/monitor.js";
import GC from "../../global-constants.js";
import type { LayoutServerData } from "./layoutController.js";
import type { NotificationEvent } from "../../types/notifications.js";

export type { NotificationEvent };

// Default page settings
const defaultPageSettings: PageSettingsType = {
  monitor_status_history_days: {
    desktop: GC.DEFAULT_STATUS_HISTORY_DAYS_DESKTOP,
    mobile: GC.DEFAULT_STATUS_HISTORY_DAYS_MOBILE,
  },
  monitor_layout_style: GC.DEFAULT_MONITOR_LAYOUT_STYLE,
<<<<<<< HEAD
  // G1/G2, both off: see the note on the two interfaces. Every page that exists
  // today renders exactly as it did before these settings were added.
  status_filter: { enabled: false },
  group_display: { mode: "none", collapsed_by_default: false, show_group_summary: true },
  // G3, an opt-out: a page is listed in the switcher unless it says otherwise.
  switcher: { listed: true },
=======
  monitor_latency_display: ResolveMonitorLatencyDisplay(undefined),
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
};

/**
 * Merges stored page settings over the defaults.
 *
 * **The nested blocks are merged one level down, and the top-level spread is why
 * they have to be.** `{ ...defaults, ...parsed }` replaces a nested object
 * wholesale, so a page stored before a field was added to `group_display` would
 * come back missing that field rather than defaulted - and the value read from it
 * would be `undefined`, not the default the rest of the code assumes. Spelling
 * the two new blocks out here costs three lines and removes a whole class of
 * "why is this page rendering with no summary" that only appears on pages saved
 * by an older build.
 */
function mergePageSettings(parsed: Partial<PageSettingsType> | null | undefined): PageSettingsType {
  const merged: PageSettingsType = { ...defaultPageSettings, ...(parsed ?? {}) };
  merged.status_filter = { ...defaultPageSettings.status_filter, ...(parsed?.status_filter ?? {}) };
  merged.group_display = { ...defaultPageSettings.group_display, ...(parsed?.group_display ?? {}) };
  merged.switcher = { ...defaultPageSettings.switcher, ...(parsed?.switcher ?? {}) };
  merged.monitor_status_history_days = {
    ...defaultPageSettings.monitor_status_history_days,
    ...(parsed?.monitor_status_history_days ?? {}),
  };
  return merged;
}

export interface NotificationPayload {
  notifications: NotificationEvent[];
}

// Type for incident with comments
export type IncidentWithComments = IncidentRecord & {
  comments: IncidentCommentRecord[];
};

//ongoing maintenance function using maintenance tables
const GetOngoingMaintenances = async (
  monitor_tags: string[],
  nowTs: number,
): Promise<MaintenanceEventsMonitorList[]> => {
  const ongoingMaintenances = await db.getOngoingMaintenanceEventsForMonitorList(nowTs, monitor_tags);
  return ongoingMaintenances;
};

//given array of monitor tags, get ongoing incidents for dashboard
export const GetOngoingIncidentsForMonitorList = async (
  monitor_tags: string[],
): Promise<IncidentForMonitorListWithComments[]> => {
  const now = GetMinuteStartNowTimestampUTC();
  const ongoingIncidents = await db.getOngoingIncidentsForMonitorListWithComments(now, monitor_tags);
  return ongoingIncidents;
};

//given array of monitor tags, get recently resolved incidents for dashboard
export const GetResolvedIncidentsForMonitorList = async (
  monitor_tags: string[],
  limit: number = 5,
  daysInPast: number = 7,
): Promise<IncidentForMonitorListWithComments[]> => {
  const now = GetMinuteStartNowTimestampUTC();
  return await db.getResolvedIncidentsForMonitorListWithComments(now, monitor_tags, limit, daysInPast);
};

// ============ Maintenance Events for Monitor List ============

/**
 * Get ongoing maintenance events for a list of monitors
 * Returns maintenance events that are currently in progress
 */
export const GetOngoingMaintenanceEventsForMonitorList = async (
  monitor_tags: string[],
): Promise<MaintenanceEventsMonitorList[]> => {
  const now = GetMinuteStartNowTimestampUTC();
  const ongoingMaintenances = await db.getOngoingMaintenanceEventsForMonitorList(now, monitor_tags);
  return ongoingMaintenances;
};

/**
 * Get past/completed maintenance events for a list of monitors
 * Returns maintenance events that ended within the specified days
 */
export const GetPastMaintenanceEventsForMonitorList = async (
  monitor_tags: string[],
  limit: number = 5,
  daysInPast: number = 7,
): Promise<MaintenanceEventsMonitorList[]> => {
  const now = GetMinuteStartNowTimestampUTC();
  const pastMaintenances = await db.getPastMaintenanceEventsForMonitorList(now, monitor_tags, limit, daysInPast);
  return pastMaintenances;
};

/**
 * Get upcoming maintenance events for a list of monitors
 * Returns scheduled maintenance events within the specified days
 */
export const GetUpcomingMaintenanceEventsForMonitorList = async (
  monitor_tags: string[],
  limit: number = 5,
  daysInFuture: number = 7,
): Promise<MaintenanceEventsMonitorList[]> => {
  const now = GetMinuteStartNowTimestampUTC();
  const upcomingMaintenances = await db.getUpcomingMaintenanceEventsForMonitorList(
    now,
    monitor_tags,
    limit,
    daysInFuture,
  );
  return upcomingMaintenances;
};

// ============ Incident Detail Functions ============

/**
 * Get incident by ID
 */
export const GetIncidentById = async (id: number): Promise<Omit<IncidentRecord, "incident_source"> | undefined> => {
  const incident = await db.getIncidentById(id);
  // KENER-159. A draft has no public page until it is published.
  return incident?.status === GC.DRAFT ? undefined : incident;
};

/**
 * Get incident comments by incident ID
 */
export const GetIncidentCommentsByIncidentId = async (incident_id: number): Promise<IncidentCommentRecord[]> => {
  return await db.getActiveIncidentComments(incident_id);
};

/**
 * Get affected monitors by incident ID
 */
export const GetAffectedMonitorsByIncidentId = async (
  incident_id: number,
  includeHidden = false,
): Promise<Array<IncidentMonitorDetailRecord>> => {
  return await db.getMonitorsByIncidentId(incident_id, includeHidden);
};

// ============ Page Dashboard Data ============

export interface PageNavItem {
  page_title: string;
  page_path: string;
  page_header: string;
  page_logo: string | null;
  /**
   * G4. The page's primary custom domain, when it has one.
   *
   * The switcher links to it absolutely rather than to a path on the current
   * host, which is G3's deferred constraint: once a page lives on its own
   * domain, a relative link from a sibling page's domain would 404 or, worse,
   * silently serve the wrong page. Null means "same host, use the path".
   */
  primary_hostname?: string | null;
}

export interface PageDashboardData {
  pageStatus: PageStatus;
  ongoingIncidents: IncidentForMonitorListWithComments[];
  ongoingMaintenances: MaintenanceEventsMonitorList[];
  upcomingMaintenances: MaintenanceEventsMonitorList[];
  monitorTags: string[];
  monitorGroupMembersByTag: Record<string, string[]>;
<<<<<<< HEAD
  /**
   * G2: each monitor's `category_name`, keyed by the same tag as `monitorTags`.
   *
   * Keyed on the *physical* tag on purpose: `monitorTags` comes from
   * `pages_monitors.monitor_tag` and `GetMonitorsParsed` leaves `monitor.tag`
   * physical, so the two agree. Keying it on the per-org slug instead would
   * silently miss every lookup on a prefixed org and drop every monitor into the
   * uncategorised section, which looks like a rendering choice rather than a bug.
   *
   * A tag with no entry here is uncategorised - which covers both a genuinely
   * null `category_name` and a monitor on the page that `GetMonitorsParsed` did
   * not return.
   */
  monitorCategoriesByTag: Record<string, string | null>;
  /**
   * I3e: each monitor's per-org public slug, keyed by the same physical tag.
   *
   * Keyed on the tag for exactly the reason `monitorCategoriesByTag` is, and
   * carried *alongside* the tag rather than replacing it because the two mean
   * different things to the page. The bar fetches its data by tag, which is the
   * physical key the API and the cache speak; the link it wraps has to carry the
   * slug, because `monitor_tag` holds the org's prefix and a visitor should
   * never be shown another tenant's prefix.
   *
   * A tag with no entry falls back to itself, which is correct on the default
   * org - its prefix is empty, so slug and tag are the same string.
   */
  monitorSlugsByTag: Record<string, string>;
  /**
   * Published SLO figures for this page, bucketed by where they were placed.
   *
   * Computed here rather than in either page loader because the public status
   * page exists twice - `(kener)/+page.svelte` and
   * `(kener)/[page_path]/+page.svelte` - and anything added to one of those and
   * not the other silently works on the home page and not on a named one. Both
   * call this function, so this is the only place where both get it.
   *
   * `pageSlos` are placed at the top of this page; `categorySlos` on a section
   * header, keyed by category name; `monitorSlos` beside a component, keyed by
   * physical tag for the same reason `monitorCategoriesByTag` is. A breached
   * target is folded into whichever of the three it is about even when it was
   * placed elsewhere - see `publicSloSurfacesFor`.
   */
  pageSlos: PublicSlo[];
  categorySlos: Record<string, PublicSlo[]>;
  monitorSlos: Record<string, PublicSlo[]>;
=======
  /** Hidden members per group that this viewer cannot see. Their tags are left out of monitorGroupMembersByTag. */
  monitorGroupHiddenCountByTag: Record<string, number>;
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
  monitorGroupMemberDisplayByTag: Record<string, GroupMemberDisplay>;
  pageDetails: PageRecordTyped;
  socialPagePreviewImage?: string;
  metaPageTitle?: string;
  metaPageDescription?: string;
}

<<<<<<< HEAD
// `BuildPageStatus` lived here and collapsed the latest sample of every monitor
// into one headline. It is gone: the same collapse now happens in
// `incidents/pageStatus.ts`, over each component's *derived* status rather than
// its raw sample, so an operator declaring a Partial Outage is reflected in the
// headline and in the API answer identically. See ADR 0007 for the collapse
// itself, which is unchanged.
=======
const BuildPageStatus = (latestData: Array<{ status?: string | null; latency?: number | null }>, nowTs: number) => {
  let upsInLatestData = 0;
  let downsInLatestData = 0;
  let degradedsInLatestData = 0;
  let maintenancesInLatestData = 0;
  let latencySum = 0;
  let maxLatency = 0;
  let minLatency = Infinity;

  for (const data of latestData) {
    if (data.status === GC.UP) {
      upsInLatestData++;
    } else if (data.status === GC.DOWN) {
      downsInLatestData++;
    } else if (data.status === GC.DEGRADED) {
      degradedsInLatestData++;
    } else if (data.status === GC.MAINTENANCE) {
      maintenancesInLatestData++;
    }

    const latency = data.latency || 0;
    latencySum += latency;
    if (latency > maxLatency) {
      maxLatency = latency;
    }
    if (latency < minLatency) {
      minLatency = latency;
    }
  }

  const item: TimestampStatusCount = {
    ts: nowTs,
    countOfUp: upsInLatestData,
    countOfDown: downsInLatestData,
    countOfDegraded: degradedsInLatestData,
    countOfMaintenance: maintenancesInLatestData,
    avgLatency: latencySum / (latestData.length || 1),
    latencyCount: latestData.length,
    maxLatency,
    minLatency: minLatency === Infinity ? 0 : minLatency,
  };

  return {
    statusSummary: GetStatusSummary(item),
    statusClass: GetStatusBgColor(item),
  };
};
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174

export const BuildNotificationPayload = (
  ongoingIncidents: IncidentForMonitorListWithComments[],
  ongoingMaintenances: MaintenanceEventsMonitorList[],
  pastResolvedIncidents: IncidentForMonitorListWithComments[],
  upcomingMaintenances: MaintenanceEventsMonitorList[],
  pastMaintenances: MaintenanceEventsMonitorList[],
  nowTs: number,
): NotificationPayload => {
  const notifications: Array<NotificationEvent & { sortTs: number }> = [];

  for (const incident of ongoingIncidents) {
    const ts = incident.start_date_time;
    notifications.push({
      sortTs: ts,
      eventURL: `/incidents/${incident.id}`,
      eventTitle: incident.title,
      eventDate: new Date(ts * 1000).toISOString(),
      eventType: "incident",
      eventStartDateTime: incident.start_date_time,
      eventEndDateTime: incident.end_date_time,
      eventStatus: incident.state,
    });
  }

  for (const incident of pastResolvedIncidents) {
    const ts = incident.end_date_time ?? incident.start_date_time;
    notifications.push({
      sortTs: ts,
      eventURL: `/incidents/${incident.id}`,
      eventTitle: incident.title,
      eventDate: new Date(ts * 1000).toISOString(),
      eventType: "incident",
      eventStartDateTime: incident.start_date_time,
      eventEndDateTime: incident.end_date_time,
      eventStatus: incident.state,
    });
  }

  for (const maintenance of ongoingMaintenances) {
    const ts = maintenance.start_date_time;
    notifications.push({
      sortTs: ts,
      eventURL: `/maintenances/${maintenance.id}`,
      eventTitle: maintenance.title,
      eventDate: new Date(ts * 1000).toISOString(),
      eventType: "maintenance",
      eventStartDateTime: maintenance.start_date_time,
      eventEndDateTime: maintenance.end_date_time,
      eventStatus: GC.ONGOING,
    });
  }

  for (const maintenance of upcomingMaintenances) {
    const ts = maintenance.start_date_time;
    notifications.push({
      sortTs: ts,
      eventURL: `/maintenances/${maintenance.id}`,
      eventTitle: maintenance.title,
      eventDate: new Date(ts * 1000).toISOString(),
      eventType: "maintenance",
      eventStartDateTime: maintenance.start_date_time,
      eventEndDateTime: maintenance.end_date_time,
      eventStatus: GC.SCHEDULED,
    });
  }

  for (const maintenance of pastMaintenances) {
    const ts = maintenance.end_date_time;
    notifications.push({
      sortTs: ts,
      eventURL: `/maintenances/${maintenance.id}`,
      eventTitle: maintenance.title,
      eventDate: new Date(ts * 1000).toISOString(),
      eventType: "maintenance",
      eventStartDateTime: maintenance.start_date_time,
      eventEndDateTime: maintenance.end_date_time,
      eventStatus: GC.COMPLETED,
    });
  }

  return {
    notifications: notifications.sort((a, b) => a.sortTs - b.sortTs).map(({ sortTs, ...item }) => item),
  };
};

/**
 * Get all dashboard data for a status page
 * @param pagePath - The URL path of the page (e.g., "/" or "/api")
 * @returns Dashboard data or null if page not found
 */
export const GetPageDashboardData = async (
  pagePath: string,
  layoutData: LayoutServerData,
): Promise<PageDashboardData | null> => {
  const pageData = await GetPageByPathWithMonitors(pagePath, layoutData.canSeeHiddenMonitors);
  if (!pageData) {
    return null;
  }

  const { page: pageDetails, monitors: pageMonitors } = pageData;
  const monitorTags = pageMonitors.map((pm) => pm.monitor_tag);

  // Parse page settings with defaults
  let settings: PageSettingsType = mergePageSettings(null);
  if (pageDetails.page_settings_json) {
    try {
      const parsed =
        typeof pageDetails.page_settings_json === "string"
          ? JSON.parse(pageDetails.page_settings_json)
          : pageDetails.page_settings_json;
      settings = mergePageSettings(parsed);
    } catch {
      settings = mergePageSettings(null);
    }
  }
  const nowTs = GetMinuteStartNowTimestampUTC();

  // Convert to PageRecordTyped with parsed settings
  const pageDetailsTyped: PageRecordTyped = {
    id: pageDetails.id,
    page_path: pageDetails.page_path,
    page_title: pageDetails.page_title,
    page_header: pageDetails.page_header,
    page_subheader: pageDetails.page_subheader,
    page_logo: pageDetails.page_logo,
    page_settings: settings,
    created_at: pageDetails.created_at,
    updated_at: pageDetails.updated_at,
  };

  let socialPagePreviewImage: string | undefined = layoutData.socialPreviewImage;
  let metaPageTitle: string | undefined = layoutData.metaSiteTitle;
  let metaPageDescription: string | undefined = layoutData.metaSiteDescription;
  if (!!pageDetails.page_settings_json) {
    try {
      const pageSettings = JSON.parse(pageDetails.page_settings_json);
      if (pageSettings) {
        socialPagePreviewImage = pageSettings.socialPagePreviewImage || layoutData.socialPreviewImage;
        metaPageTitle = pageSettings.metaPageTitle || layoutData.metaSiteTitle;
        metaPageDescription = pageSettings.metaPageDescription || layoutData.metaSiteDescription;
      }
    } catch (e) {
      // Ignore JSON parsing errors and fallback to layout data or defaults
    }
  }

  if (monitorTags.length === 0) {
    // A page with no components can still carry a page-scoped SLO: the contract
    // is about the page, and an operator emptying it does not retract it.
    const emptySurfaces = publicSloSurfacesFor(await db.getPublishedSlaTargets(), {
      pageRef: String(pageDetails.id),
      monitors: new Set<string>(),
      categories: new Set<string>(),
      // A page with no components renders no sections whatever the setting says.
      hasCategorySections: false,
    });
    return {
      pageStatus: await getPageStatus([], nowTs),
      ongoingIncidents: [],
      ongoingMaintenances: [],
      upcomingMaintenances: [],
      monitorTags,
      monitorGroupMembersByTag: {},
<<<<<<< HEAD
      monitorCategoriesByTag: {},
      monitorSlugsByTag: {},
      ...emptySurfaces,
=======
      monitorGroupHiddenCountByTag: {},
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
      monitorGroupMemberDisplayByTag: {},
      pageDetails: pageDetailsTyped,
      socialPagePreviewImage,
      metaPageTitle,
      metaPageDescription,
    };
  }
  const eventSettings = layoutData.eventDisplaySettings;
  const showInlineEvents = eventSettings.showInlineEvents === true;
  // Fetch all dashboard data in parallel (respecting feature toggles)
  const [latestData, parsedMonitors, ongoingIncidents, ongoingMaintenances, upcomingMaintenances] = await Promise.all([
    GetLatestMonitoringDataAllActive(monitorTags),
    GetMonitorsParsed({
      tags: monitorTags,
      status: "ACTIVE",
      is_hidden: layoutData.canSeeHiddenMonitors ? undefined : "NO",
    }),
    showInlineEvents && eventSettings.incidents.enabled && eventSettings.incidents.ongoing.show
      ? GetOngoingIncidentsForMonitorList(monitorTags)
      : Promise.resolve([] as IncidentForMonitorListWithComments[]),
    showInlineEvents && eventSettings.maintenances.enabled && eventSettings.maintenances.ongoing.show
      ? GetOngoingMaintenances(monitorTags, nowTs)
      : Promise.resolve([] as MaintenanceEventsMonitorList[]),
    showInlineEvents && eventSettings.maintenances.enabled && eventSettings.maintenances.upcoming.show
      ? GetUpcomingMaintenanceEventsForMonitorList(
          monitorTags,
          eventSettings.maintenances.upcoming.maxCount,
          eventSettings.maintenances.upcoming.daysInFuture,
        )
      : Promise.resolve([] as MaintenanceEventsMonitorList[]),
  ]);

<<<<<<< HEAD
  // Derived server-side over the components, not collapsed from raw samples
  // (C2b). The value the page prints, the value the API returns and the value a
  // `page.status_changed` webhook carries are now the same computation, which is
  // what makes them capable of agreeing.
  const pageStatus = await getPageStatus(monitorTags, nowTs, latestData as LatestStatus[]);
  const monitorGroupMembersByTag: Record<string, string[]> = {};
  // G2. Trimmed and emptied to null here rather than in the component, so
  // "   " and "" and null are one case by the time anything renders them.
  const monitorCategoriesByTag: Record<string, string | null> = {};
  // I3e. `|| tag` rather than `?? tag`: a slug that is present but empty is as
  // unusable in a URL as one that is missing.
  const monitorSlugsByTag: Record<string, string> = {};
  for (const monitor of parsedMonitors) {
    const category = (monitor.category_name ?? "").trim();
    monitorCategoriesByTag[monitor.tag] = category.length > 0 ? category : null;
    monitorSlugsByTag[monitor.tag] = monitor.slug || monitor.tag;
  }
=======
  const pageStatus = BuildPageStatus(latestData, nowTs);
  const allGroupMembersByTag: Record<string, string[]> = {};
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
  const monitorGroupMemberDisplayByTag: Record<string, GroupMemberDisplay> = {};

  for (const monitor of parsedMonitors) {
    if (monitor.monitor_type !== "GROUP") continue;

    const groupData = monitor.type_data as GroupMonitorTypeData;
    allGroupMembersByTag[monitor.tag] = MemberTags(groupData);
    monitorGroupMemberDisplayByTag[monitor.tag] = ResolveGroupMemberDisplay(groupData?.memberDisplay);
  }

<<<<<<< HEAD
  // F1a. Published SLO figures, bucketed by the surface they were placed on.
  // One read for all three surfaces; see `getPublishedSlaTargets`.
  //
  // Both `allowedRefs` sets are built from what this page actually shows, so a
  // target belonging to another page's components never reaches this page's
  // hydration payload.
  const sloSurfaces = publicSloSurfacesFor(await db.getPublishedSlaTargets(), {
    pageRef: String(pageDetails.id),
    monitors: new Set(monitorTags),
    categories: new Set(
      Object.values(monitorCategoriesByTag).filter((category): category is string => category !== null),
    ),
    // With Component Grouping off this page draws no section headers, so a
    // category figure has nowhere to go and falls back to the page-top panel.
    hasCategorySections: settings.group_display?.mode === "category",
  });
=======
  const { membersByTag: monitorGroupMembersByTag, hiddenCountByTag: monitorGroupHiddenCountByTag } =
    await GroupMembersForViewer(allGroupMembersByTag, layoutData.canSeeHiddenMonitors, GetMonitors);
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174

  return {
    pageStatus,
    ongoingIncidents,
    ongoingMaintenances,
    upcomingMaintenances,
    monitorTags,
    monitorGroupMembersByTag,
<<<<<<< HEAD
    monitorCategoriesByTag,
    monitorSlugsByTag,
    ...sloSurfaces,
=======
    monitorGroupHiddenCountByTag,
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
    monitorGroupMemberDisplayByTag,
    pageDetails: pageDetailsTyped,
    socialPagePreviewImage,
    metaPageTitle,
    metaPageDescription,
  };
};

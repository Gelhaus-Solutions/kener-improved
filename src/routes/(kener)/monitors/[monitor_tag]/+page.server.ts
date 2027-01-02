import type { PageServerLoad } from "./$types";
import { error } from "@sveltejs/kit";
import db from "$lib/server/db/db";
import { GroupMembersForViewer, MemberTags } from "$lib/server/groupMembers";
import {
  GetOngoingIncidentsForMonitorList,
  GetResolvedIncidentsForMonitorList,
  GetOngoingMaintenanceEventsForMonitorList,
  GetPastMaintenanceEventsForMonitorList,
  GetUpcomingMaintenanceEventsForMonitorList,
} from "$lib/server/controllers/dashboardController.js";
import { GetNowTimestampUTC, UptimeCalculator } from "$lib/server/tool";
import GC from "$lib/global-constants.js";
<<<<<<< HEAD
import { ParseLatency, ResolveGroupMemberDisplay, ResolveSslExpiresAtMs } from "$lib/clientTools";
import { componentImpactSummary, componentImpactTextClass } from "$lib/server/incidents/pageStatus";
import { getMonitorDependencyView } from "$lib/server/incidents/dependencyView";
import { AttachSslCacheFields, GetMonitorsParsed } from "$lib/server/controllers/monitorsController";
import { ResolvePublicMonitorTag } from "$lib/server/controllers/publicMonitorResolver";
import { publishedSlosFor } from "$lib/server/services/sloPublic";
import { regionMapForMonitor } from "$lib/server/regions/mapData";
=======
import { publicServiceUrl } from "$lib/server/api-server/monitor-bar/shared";
import {
  GetStatusColor,
  GetStatusSummary,
  FormatMonitorValue,
  IsReading,
  ResolveGroupMemberDisplay,
  ResolveMonitorValueDisplay,
  ResolveSslExpiresAtMs,
} from "$lib/clientTools";
import { AttachSslCacheFields, GetMonitors, GetMonitorsParsed } from "$lib/server/controllers/monitorsController";
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
import type { GroupMemberDisplay, GroupMonitorTypeData } from "$lib/server/types/monitor";
import type { MonitorSettings } from "$lib/server/types/db";

export const load: PageServerLoad = async ({ params, parent }) => {
  const { monitor_tag } = params;
  const parentData = await parent();
  // I3e: the URL carries the monitor's per-org slug. Identical to the tag for
  // the default org, so existing links are unaffected.
  const resolvedTag = (await ResolvePublicMonitorTag(monitor_tag)) ?? monitor_tag;
  // Hidden monitors only for a reader whose role has monitors.read (upstream #697).
  const is_hidden = parentData.canSeeHiddenMonitors ? undefined : "NO";
  const monitors = await GetMonitorsParsed({ tag: resolvedTag, status: "ACTIVE", is_hidden });
  const monitor = monitors[0];
  if (!monitor) {
    throw error(404, { message: "Monitor not found" });
  }

  // The *physical* tag, not the URL segment (KENER-127). The loader resolves the
  // slug a few lines up and then threw the result away here, so in an org with a
  // `tag_prefix` these three queries asked about a tag that does not exist and a
  // monitor in an active incident rendered a clean page with no incident on it.
  // Invisible on the default org, where slug and tag are the same string.
  const monitorTags = [monitor.tag];

  const eventSettings = parentData.eventDisplaySettings;
  const showInlineEvents = eventSettings.showInlineEvents === true;
  // B13. Never allowed to take the page down: a monitor page that fails to
  // render because a decorative map could not be built would be a far worse
  // outcome than a missing map, and this is the public status page.
  // `resolvedTag`, not the URL segment. The public URL carries the per-org SLUG
  // and `monitoring_data` is keyed on the physical TAG, so passing the segment
  // would find no samples on any org with a tag prefix and the map would be
  // silently empty there while working on the default org.
  //
  // Turned off per monitor, because the monitor page is where the map is
  // actually displayed. Absent means shown, so a monitor that already has probe
  // regions keeps the map it has. Checked HERE rather than in the component so a
  // hidden map costs no query and ships no region list to the browser: "not
  // rendered" and "not sent" are different amounts of not showing something.
  const showRegionMap = (monitor.monitor_settings_json as MonitorSettings | undefined)?.show_region_map !== false;
  const regionMap = showRegionMap
    ? await regionMapForMonitor(resolvedTag).catch((error) => {
        console.warn("region map unavailable:", error instanceof Error ? error.message : String(error));
        return [];
      })
    : [];

  const [ongoingIncidents, ongoingMaintenances, upcomingMaintenances] = await Promise.all([
    showInlineEvents && eventSettings.incidents.enabled && eventSettings.incidents.ongoing.show
      ? GetOngoingIncidentsForMonitorList(monitorTags)
      : Promise.resolve([]),
    showInlineEvents && eventSettings.maintenances.enabled && eventSettings.maintenances.ongoing.show
      ? GetOngoingMaintenanceEventsForMonitorList(monitorTags)
      : Promise.resolve([]),
    showInlineEvents && eventSettings.maintenances.enabled && eventSettings.maintenances.upcoming.show
      ? GetUpcomingMaintenanceEventsForMonitorList(
          monitorTags,
          eventSettings.maintenances.upcoming.maxCount,
          eventSettings.maintenances.upcoming.daysInFuture,
        )
      : Promise.resolve([]),
  ]);

  const nowSeconds = GetNowTimestampUTC();

  // The timestamp and the latency still come from the monitor's own last sample:
  // both are facts about a check that ran, and neither is something a declared
  // incident or a dependency could sensibly supply.
  const lastStatus = await db.getLatestMonitoringData(monitor.tag);
  const lastSampleTimestamp = lastStatus ? lastStatus.timestamp : nowSeconds;
  const lastSampleLatency = lastStatus?.latency ?? 0;
  const sslStatus = monitor.monitor_type === "SSL" ? await AttachSslCacheFields(lastStatus) : null;
<<<<<<< HEAD

  // The status, however, is derived exactly as the status page derives it:
  // declared incidents and maintenances first, then C3's dependency rollup.
  // Until now this page collapsed its own latest sample instead, so a component
  // the graph had moved read one way on the status page and another on its own -
  // and there was no way for a visitor to find out which was true.
  const dependencyView = await getMonitorDependencyView(monitor.tag, nowSeconds);
=======
  const monitorValueDisplay = ResolveMonitorValueDisplay(monitor.monitor_settings_json);
  const lastReading = IsReading(lastStatus?.latency, monitorValueDisplay) ? (lastStatus?.latency as number) : null;
  //use uptime calculator tool to parse
  let item: TimestampStatusCount = {
    ts: lastStatus ? lastStatus.timestamp : GetNowTimestampUTC(),
    countOfUp: lastStatus && lastStatus.status === GC.UP ? 1 : 0,
    countOfDown: lastStatus && lastStatus.status === GC.DOWN ? 1 : 0,
    countOfDegraded: lastStatus && lastStatus.status === GC.DEGRADED ? 1 : 0,
    countOfMaintenance: lastStatus && lastStatus.status === GC.MAINTENANCE ? 1 : 0,
    avgLatency: lastReading ?? 0,
    latencyCount: lastReading === null ? 0 : 1,
    maxLatency: lastReading ?? 0,
    minLatency: lastReading ?? 0,
  };
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174

  //get status summary
  let extendedTags: string[] = [];
  let groupHiddenCount = 0;
  let groupMemberDisplay: GroupMemberDisplay | undefined;
  if (monitor.monitor_type === "GROUP") {
    const groupData = monitor.type_data as GroupMonitorTypeData;
<<<<<<< HEAD
    const memberTags = groupData.monitors.map((m) => m.tag);
    extendedTags = extendedTags.concat(memberTags);
    groupMemberDisplay = ResolveGroupMemberDisplay(groupData.memberDisplay);
  }

  if (extendedTags.length > 0) {
    const parsedExtendedMonitors = await GetMonitorsParsed({ tags: extendedTags, status: "ACTIVE", is_hidden });
    // KENER-126: this list is serialised into the page and the browser then asks
    // the bar endpoint for each tag in it. Taken straight from `type_data` it
    // published the tag of any hidden or inactive group member, which is how a
    // monitor an operator hid became reachable. Narrowed to the members that
    // survived the query above, which already applies the visibility filter
    // (hidden members stay for a reader whose role has monitors.read).
    //
    // A GROUP monitor's own *status* still comes from every member, hidden ones
    // included, because that is what `groupCall` computed at check time. Hiding a
    // member conceals it; it does not remove it from the group.
    const visibleTags = new Set(parsedExtendedMonitors.map((m) => m.tag));
    extendedTags = extendedTags.filter((tag) => visibleTags.has(tag));
    for (const parsedMonitor of parsedExtendedMonitors) {
      if (parsedMonitor.monitor_type !== "GROUP") continue;

      const groupData = parsedMonitor.type_data as GroupMonitorTypeData;
      if (!groupData?.monitors || !Array.isArray(groupData.monitors)) continue;

      monitorGroupMembersByTag[parsedMonitor.tag] = groupData.monitors.map((member) => member.tag);
    }
=======
    const { membersByTag, hiddenCountByTag } = await GroupMembersForViewer(
      { [monitor_tag]: MemberTags(groupData) },
      parentData.canSeeHiddenMonitors,
      GetMonitors,
    );
    extendedTags = membersByTag[monitor_tag];
    groupHiddenCount = hiddenCountByTag[monitor_tag];
    groupMemberDisplay = ResolveGroupMemberDisplay(groupData?.memberDisplay);
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
  }

  // F1a: the published SLO panel.
  //
  // **Placed here explicitly, not merely published.** A target appears on this
  // page when an operator put `COMPONENT_PAGE` in its placements, which only a
  // monitor-scoped target may do. A page- or category-scoped figure measures
  // something wider than this page is about, so attaching it to one component
  // would state the wrong number about the wrong thing - and those scopes now
  // have surfaces of their own rather than silently having none.
  //
  // The projection runs in `services/sloPublic.ts`, shared with the two status
  // pages, and is what keeps burn rates and the rest of the row from being
  // serialised into the HTML whether or not anything renders them.
  const publishedSlos = publishedSlosFor(await db.getPublishedSlaTargets(), "COMPONENT_PAGE", monitor.tag);

  let maxDays: number = parentData.isMobile
    ? GC.DEFAULT_STATUS_HISTORY_DAYS_MOBILE
    : GC.DEFAULT_STATUS_HISTORY_DAYS_DESKTOP;
  if (monitor.monitor_settings_json?.monitor_status_history_days) {
    maxDays = parentData.isMobile
      ? monitor.monitor_settings_json.monitor_status_history_days.mobile || GC.DEFAULT_STATUS_HISTORY_DAYS_MOBILE
      : monitor.monitor_settings_json.monitor_status_history_days.desktop || GC.DEFAULT_STATUS_HISTORY_DAYS_DESKTOP;
  }
  return {
    ...{
      monitorTag: monitor_tag,
      // B13. The PHYSICAL tag, alongside the URL segment above rather than
      // instead of it.
      //
      // `monitorTag` is the per-org SLUG, because it is what the embed, the
      // badge and every public link this page renders have to carry. The live
      // stream is the other way round: `monitoring_data` is keyed by tag and
      // `publishRegionStatus` puts the tag on the wire, so keying the region
      // overrides by `monitorTag` matched nothing on any org with a `tag_prefix`
      // - a map that stayed at its load-time colours for ever while the stream
      // sat there delivering perfectly good events. Identical strings on the
      // default org, which is exactly why it is invisible until it is not.
      monitorPhysicalTag: monitor.tag,
      monitorName: monitor.name,
      monitorImage: monitor.image,
      monitorDescription: monitor.description,
      monitorId: monitor.id,
<<<<<<< HEAD
      monitorLastStatus: componentImpactSummary(dependencyView.impact, dependencyView.silent),
      textClass: componentImpactTextClass(dependencyView.impact, dependencyView.silent),
      // Only when the graph is what moved the headline. Any other time the two
      // agree, and a second status line saying the same thing is noise.
      monitorOwnStatus: dependencyView.source === "rollup" ? dependencyView.ownStatus : null,
      inheritedFrom: dependencyView.inheritedFrom,
      dependsOnTags: dependencyView.dependsOn.map((node) => node.monitor_tag),
      partOfTags: dependencyView.partOf.map((node) => node.monitor_tag),
      monitorLastStatusTimestamp: lastSampleTimestamp,
      monitorLastLatency: ParseLatency(lastSampleLatency),
=======
      monitorLastStatus: GetStatusSummary(item),
      textClass: GetStatusColor(item),
      monitorLastStatusTimestamp: item.ts,
      monitorLastLatency: item.latencyCount > 0 ? FormatMonitorValue(item.avgLatency, monitorValueDisplay) : "",
      monitorValueDisplay,
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
      monitorType: monitor.monitor_type,
      monitorSslExpiresAt: ResolveSslExpiresAtMs(sslStatus),
      monitorSslTrusted: sslStatus?.cert_trusted ?? null,
      monitorIssuerCn: sslStatus?.issuer_cn ?? null,
      monitorIssuerO: sslStatus?.issuer_o ?? null,
      ongoingIncidents,
      ongoingMaintenances,
      upcomingMaintenances,
      externalUrl: publicServiceUrl(monitor.external_url),
      extendedTags,
<<<<<<< HEAD
      monitorGroupMembersByTag,
      publishedSlos,
=======
      groupHiddenCount,
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
      groupMemberDisplay,
      maxDays,
      // B13 stage 1. Which probe regions are seeing this monitor, and how.
      //
      // Built server-side so the map is in the first paint rather than after a
      // fetch, and by the same builder the admin screen uses so the two cannot
      // drift. Empty on an install with no probe agents, where the only region
      // is the merged verdict, which is not a place.
      regionMap,
      monitorSharingOptions: {
        showShareBadgeMonitor: monitor.monitor_settings_json?.sharing_options?.showShareBadgeMonitor ?? true,
        showShareEmbedMonitor: monitor.monitor_settings_json?.sharing_options?.showShareEmbedMonitor ?? true,
      },
    },
  };
};

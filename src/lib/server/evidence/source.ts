import db from "../db/db.js";
import { currentOrgIdOrDefault } from "../db/orgContext.js";
import { MERGED_REGION_ID } from "../db/regions.js";
import version from "../../version.js";
import { rollupsUsable } from "../services/uptimeAggregator.js";
import { resolveScopeTags, type MonitorScopeType } from "../services/monitorScope.js";
import {
  ReportUnavailableError,
  buildReportModel,
  prepareReport,
  termsFrom,
  type ReportRequest,
} from "../reports/reportData.js";
import { csvUptimeReportStream } from "../reports/csvUptimeReport.js";
import { collectSloRows, incidentSectionsFrom } from "../reports/reportExtras.js";
import { pdfToBuffer, renderUptimePdf } from "../reports/pdfUptimeReport.js";
import { buildIncidentReport } from "../reports/incidentReport.js";
import { ROLLUP_GRAIN_SECONDS, type AuditLogRecord, type MonitorRollup, type RollupGrain } from "../types/db.js";
import type { EvidenceData, EvidenceIncident, EvidenceMaintenanceEvent, EvidenceMonitor } from "./types.js";

/**
 * Reading everything an evidence archive needs from the database (J5).
 *
 * This is composition and nothing else. The uptime figures are `buildReportModel`,
 * the incident log is `buildIncidentReport`, the SLO rows are `collectSloRows`:
 * the same functions the Reports screen, the v5 API and the scheduled PDF call,
 * so an archive cannot state a number the product does not.
 *
 * Runs inside an organisation context. Every query below is tenant scoped by the
 * repository, so nothing here can reach another org's rows.
 */

export interface EvidenceRequest {
  scopeType: MonitorScopeType;
  scopeRef: string;
  /** UTC seconds, inclusive. */
  from: number;
  /** UTC seconds, exclusive. */
  to: number;
  grain: RollupGrain;
  excludeMaintenance: boolean;
  degradedCountsAsBad: boolean;
}

/** The gap analysis reads hourly rollups whatever grain the bucket CSV uses. */
const GAP_GRAIN: RollupGrain = "1h";

async function* textOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      yield decoder.decode(next.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function gatherEvidence(request: EvidenceRequest, now: number): Promise<EvidenceData> {
  const reportRequest: ReportRequest = {
    scopeType: request.scopeType,
    scopeRef: request.scopeRef,
    from: request.from,
    to: request.to,
    grain: request.grain,
    excludeMaintenance: request.excludeMaintenance,
    degradedCountsAsBad: request.degradedCountsAsBad,
    regionId: MERGED_REGION_ID,
  };

  // The gap analysis would call every monitor dark for the whole period if the
  // hourly rollups were not built yet, which is a claim the evidence must not make.
  if (!(await rollupsUsable(GAP_GRAIN))) {
    throw new ReportUnavailableError(
      "Hourly rollups are not available yet, so monitoring gaps cannot be determined. Try again once the backfill has finished.",
    );
  }

  const prepared = await prepareReport(reportRequest);
  const model = await buildReportModel(reportRequest, now);
  const { range } = model;
  const scopeTags = request.scopeType === "ALL" ? null : await resolveScopeTags(request.scopeType, request.scopeRef);
  const tagSet = scopeTags === null ? null : new Set(scopeTags);

  const orgId = currentOrgIdOrDefault();
  const org = await db.getOrgById(orgId);

  const slos = await collectSloRows(model);

  // ------------------------------------------------------------ incidents
  const incidentReport = await buildIncidentReport({
    scopeType: request.scopeType,
    scopeRef: request.scopeRef,
    from: range.from,
    to: range.to,
  });
  const incidents: EvidenceIncident[] = [];
  for (const incident of incidentReport.incidents) {
    const comments = await db.getIncidentComments(incident.id);
    const postmortem = (await db.getPostmortemByIncidentId(incident.id)) ?? null;
    incidents.push({
      ...incident,
      comments: comments.map((c) => ({
        at: Number(c.commented_at),
        comment: String(c.comment),
        state: String(c.state),
        status: String(c.status),
      })),
      postmortem,
    });
  }

  // ------------------------------------------------------------ maintenance
  const events = await db.getMaintenanceEventsOverlapping(range.from, range.to);
  const tagsByMaintenance = await db.getMonitorTagsForMaintenances([...new Set(events.map((e) => e.maintenance_id))]);
  const maintenance: EvidenceMaintenanceEvent[] = [];
  for (const event of events) {
    const global = event.is_global === "YES";
    const tags = tagsByMaintenance.get(event.maintenance_id) ?? [];
    if (tagSet !== null && !global && !tags.some((tag) => tagSet.has(tag))) continue;
    const updates = await db.getMaintenanceUpdatesByEventId(event.event_id);
    maintenance.push({
      eventId: event.event_id,
      maintenanceId: event.maintenance_id,
      title: event.title,
      description: event.description,
      status: event.status,
      startedAt: Number(event.start_date_time),
      endedAt: Number(event.end_date_time),
      components: global ? null : tags,
      suppressAlerts: event.suppress_alerts,
      updates: updates.map((u) => ({
        at: Number(u.posted_at),
        eventStatus: String(u.event_status),
        text: String(u.update_text),
      })),
    });
  }

  // ------------------------------------------------------------ monitors
  const componentTags = model.components.map((c) => c.monitor_tag);
  const monitorRows = componentTags.length > 0 ? await db.getMonitorsByTags(componentTags) : [];
  const monitors: EvidenceMonitor[] = monitorRows
    .map((m) => ({
      tag: String(m.tag),
      name: String(m.name),
      type: String(m.monitor_type),
      category: m.category_name ?? null,
      cron: m.cron ?? null,
      hidden: m.is_hidden === "YES",
      status: m.status ?? null,
    }))
    .sort((a, b) => a.tag.localeCompare(b.tag));

  const pdf = async () => {
    const extras = incidentSectionsFrom(incidentReport, range.from, range.to);
    const doc = renderUptimePdf(model, { slos, incidentMetrics: extras.metrics, incidents: extras.incidents });
    return await pdfToBuffer(doc);
  };

  return {
    generatedAt: now,
    generator: version() ?? null,
    org: { id: orgId, name: org?.name ?? `Organisation ${orgId}` },
    scope: { type: request.scopeType, ref: request.scopeRef, label: prepared.label },
    range,
    terms: termsFrom(reportRequest),
    model,
    slos,
    monitors,
    incidents,
    incidentMetrics: incidentReport.metrics,
    incidentsTruncated: incidentReport.truncated,
    maintenance,
    auditEarliestTs: await db.getEarliestAuditTs(),
    auditRows: () =>
      db.streamAuditLog({ start: range.from, end: range.to }) as unknown as AsyncIterable<AuditLogRecord>,
    uptimeBucketLines: async function* () {
      const stream = await csvUptimeReportStream({
        monitorTags: prepared.monitorTags,
        range,
        regionId: MERGED_REGION_ID,
        terms: termsFrom(reportRequest),
      });
      yield* textOf(stream);
    },
    hourlyBuckets: async function* () {
      const source = db.streamRollups(GAP_GRAIN, prepared.monitorTags, MERGED_REGION_ID, range.from, range.to);
      for await (const row of source as unknown as AsyncIterable<MonitorRollup>) {
        yield {
          tag: String(row.monitor_tag),
          point: {
            start: Number(row.bucket_start),
            total: Number(row.count_total ?? 0),
            noData: Number(row.count_no_data ?? 0),
          },
        };
      }
    },
    hourlyStep: ROLLUP_GRAIN_SECONDS[GAP_GRAIN],
    pdf,
  };
}

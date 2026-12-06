import type { AuditLogRecord, MonitorRecord } from "../types/db.js";
import type { PostmortemRecord } from "../types/postmortem.js";
import type { ReportModel, ReportRange } from "../reports/reportData.js";
import type { PdfSloRow } from "../reports/pdfUptimeReport.js";
import type { IncidentMetricsReport } from "../incidents/metricsAggregate.js";
import type { IncidentReportResult } from "../reports/incidentReport.js";
import type { SloTerms } from "../services/slo.js";
import type { BucketPoint } from "./limitations.js";
import type { MonitorScopeType } from "../services/monitorScope.js";

/**
 * Everything one evidence archive is written from (J5).
 *
 * Gathered once by `source.ts` and handed to `bundle.ts`, which only formats and
 * hashes. The split is what lets the archive be tested without a database: a
 * fake of this is a few literals. The three iterables are the unbounded parts
 * (the audit trail, every uptime bucket, every hourly bucket for gap finding)
 * and are streamed, never collected.
 */

export interface EvidenceMonitor {
  tag: string;
  name: string;
  type: string;
  category: string | null;
  cron: string | null;
  hidden: boolean;
  status: string | null;
}

export type EvidenceIncident = IncidentReportResult["incidents"][number] & {
  comments: Array<{ at: number; comment: string; state: string; status: string }>;
  postmortem: PostmortemRecord | null;
};

export interface EvidenceMaintenanceEvent {
  eventId: number;
  maintenanceId: number;
  title: string;
  description: string | null;
  status: string;
  startedAt: number;
  endedAt: number;
  /** Null means the maintenance is global. */
  components: string[] | null;
  suppressAlerts: string | null;
  updates: Array<{ at: number; eventStatus: string; text: string }>;
}

export interface EvidenceData {
  generatedAt: number;
  generator: string | null;
  org: { id: number; name: string };
  scope: { type: MonitorScopeType; ref: string; label: string };
  range: ReportRange;
  terms: SloTerms;
  model: ReportModel;
  slos: PdfSloRow[];
  monitors: EvidenceMonitor[];
  incidents: EvidenceIncident[];
  incidentMetrics: IncidentMetricsReport;
  incidentsTruncated: boolean;
  maintenance: EvidenceMaintenanceEvent[];
  auditEarliestTs: number | null;
  /** Oldest first. */
  auditRows: () => AsyncIterable<AuditLogRecord>;
  /** The whole `uptime-buckets.csv`, header included. */
  uptimeBucketLines: () => AsyncIterable<string>;
  /** Hourly buckets ordered by tag then start, for finding gaps. */
  hourlyBuckets: () => AsyncIterable<{ tag: string; point: BucketPoint }>;
  hourlyStep: number;
  /** The uptime PDF. Null when it could not be rendered; the archive says so. */
  pdf: () => Promise<Buffer | null>;
}

export type { MonitorRecord };

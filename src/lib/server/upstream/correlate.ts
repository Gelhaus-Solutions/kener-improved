import db from "../db/db.js";

/**
 * KENER-73 (J2). Upstream incidents that overlap one of this instance's own
 * incidents in time. Read-only: nothing is written to the incident.
 */

/** How long before an incident's start an upstream incident still counts. */
export const LEAD_SECONDS = 15 * 60;

export interface UpstreamCorrelation {
  upstream_incident_id: number;
  provider_id: number;
  provider_name: string | null;
  name: string;
  status: string;
  impact: string;
  started_at: number;
  resolved_at: number | null;
  url: string | null;
  /** The incident's start minus the upstream start: positive when the upstream incident came first. */
  offset_seconds: number;
}

export async function CorrelateIncidentWithUpstream(
  incidentId: number,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<UpstreamCorrelation[] | null> {
  const incident = Number.isInteger(incidentId) ? await db.getIncidentById(incidentId) : undefined;
  if (!incident) return null;
  const start = Number(incident.start_date_time);
  const end =
    incident.end_date_time === null || incident.end_date_time === undefined
      ? nowSeconds
      : Number(incident.end_date_time);

  const overlapping = await db.getUpstreamIncidentsOverlapping(start - LEAD_SECONDS, end);
  const names = new Map((await db.getUpstreamProviders()).map((p) => [p.id, p.name]));
  return overlapping.map((u) => ({
    upstream_incident_id: u.id,
    provider_id: u.provider_id,
    provider_name: names.get(u.provider_id) ?? null,
    name: u.name,
    status: u.status,
    impact: u.impact,
    started_at: Number(u.started_at),
    resolved_at: u.resolved_at === null ? null : Number(u.resolved_at),
    url: u.shortlink,
    offset_seconds: start - Number(u.started_at),
  }));
}

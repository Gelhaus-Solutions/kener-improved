/**
 * The Statuspage v1 shapes this importer reads (KENER-99).
 *
 * Only the fields that are used or reported are typed. Everything is optional
 * where Statuspage omits it for some page configurations; the normaliser, not
 * the planner, decides what an absent field means.
 */

export const STATUSPAGE_COMPONENT_STATUSES = [
  "operational",
  "under_maintenance",
  "degraded_performance",
  "partial_outage",
  "major_outage",
] as const;

export interface StatuspageComponent {
  id: string;
  name: string;
  description?: string | null;
  /** True for a group of components, which Statuspage lists beside the components themselves. */
  group?: boolean;
  group_id?: string | null;
  position?: number;
  status?: string;
  showcase?: boolean;
  only_show_if_degraded?: boolean;
  start_date?: string | null;
  /** On a group, the ids of its components. */
  components?: string[];
}

export interface StatuspageAffectedComponent {
  code?: string;
  name?: string;
  old_status?: string;
  new_status?: string;
}

export interface StatuspageIncidentUpdate {
  id?: string;
  status?: string;
  body?: string | null;
  created_at?: string;
  display_at?: string;
  affected_components?: StatuspageAffectedComponent[] | null;
}

export interface StatuspageIncident {
  id: string;
  name: string;
  status?: string;
  impact?: string;
  created_at?: string;
  started_at?: string | null;
  resolved_at?: string | null;
  scheduled_for?: string | null;
  scheduled_until?: string | null;
  postmortem_body?: string | null;
  incident_updates?: StatuspageIncidentUpdate[];
  components?: Array<{ id: string; name?: string; status?: string }>;
}

export interface StatuspageSubscriber {
  id?: string;
  email?: string | null;
  endpoint?: string | null;
  mode?: string;
}

export interface StatuspagePageInfo {
  id?: string;
  name?: string;
  subdomain?: string;
  url?: string;
}

/**
 * One document, whether it came from a file or from the API.
 *
 * `incidents` holds realtime incidents and scheduled maintenances alike, as
 * Statuspage does; they are told apart by `scheduled_for` and by the `maintenance`
 * impact, in the planner.
 */
export interface StatuspageData {
  page: StatuspagePageInfo | null;
  /** Components and component groups, as Statuspage lists them. */
  components: StatuspageComponent[];
  incidents: StatuspageIncident[];
  subscribers: StatuspageSubscriber[];
  /** Whether the source carried subscribers at all, so "none" and "not fetched" read differently. */
  subscribersIncluded: boolean;
}

/** One thing the importer could not carry over, or chose not to, and why. */
export interface ReportNote {
  kind: string;
  /** The Statuspage id or name it is about; empty for a whole-export note. */
  subject: string;
  reason: string;
}

import type { DbTimestamp } from "./db.js";

/** KENER-73 (B8). The feed formats Kener can read. */
export type UpstreamProviderKind = "STATUSPAGE" | "GOOGLE_CLOUD";
export const UPSTREAM_PROVIDER_KINDS: readonly UpstreamProviderKind[] = ["STATUSPAGE", "GOOGLE_CLOUD"] as const;

/** A row of `upstream_providers`. */
export interface UpstreamProviderRecord {
  id: number;
  name: string;
  kind: UpstreamProviderKind;
  feed_url: string;
  /** YES or NO. */
  is_active: string;
  last_polled_at: number | null;
  last_error: string | null;
  etag: string | null;
  last_modified: string | null;
  created_at: DbTimestamp;
  updated_at: DbTimestamp;
}

/** A row of `upstream_incidents`. Times are UTC seconds. */
export interface UpstreamIncidentRecord {
  id: number;
  provider_id: number;
  external_id: string;
  name: string;
  status: string;
  impact: string;
  shortlink: string | null;
  started_at: number;
  resolved_at: number | null;
  created_at: DbTimestamp;
  updated_at: DbTimestamp;
}

/** An incident as a feed reports it, before it is stored. */
export interface ParsedUpstreamIncident {
  external_id: string;
  name: string;
  status: string;
  impact: string;
  shortlink: string | null;
  started_at: number;
  resolved_at: number | null;
}

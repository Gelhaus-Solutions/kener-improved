import type { DbTimestamp } from "./db.js";

/** KENER-79 (C8). What a related link on an incident points at. */
export type IncidentLinkKind = "POSTMORTEM" | "TICKET" | "ADVISORY" | "OTHER";
export const INCIDENT_LINK_KINDS: readonly IncidentLinkKind[] = ["POSTMORTEM", "TICKET", "ADVISORY", "OTHER"] as const;

/** A row of `incident_links`. */
export interface IncidentLinkRecord {
  id: number;
  incident_id: number;
  label: string;
  url: string;
  kind: IncidentLinkKind;
  /** YES or NO. Only YES reaches the status page. */
  is_public: string;
  created_at: DbTimestamp;
  updated_at: DbTimestamp;
}

/** What a caller sends. Every field is optional on an edit. */
export interface IncidentLinkInput {
  label?: unknown;
  url?: unknown;
  kind?: unknown;
  is_public?: unknown;
}

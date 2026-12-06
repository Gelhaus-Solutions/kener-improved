/**
 * What `kener export` writes and `kener import` reads (docs/v4/setup/backup-restore).
 *
 * The file is newline-delimited JSON: a header line, one line per row, and an
 * end line with the row counts, so a file cut short is refused rather than
 * restored in part.
 */

export const EXPORT_FORMAT = 1;

/**
 * How much history an export carries. Configuration and records (monitors,
 * pages, incidents, maintenances, users, subscribers) are always in it.
 *
 * - `none`: no samples, no rollups.
 * - `rollups`: the rolled-up history the bars and reports read, without raw samples.
 * - `all`: everything, including raw samples and the logs (audit, deliveries, inbound alerts).
 */
export const HISTORY_LEVELS = ["none", "rollups", "all"] as const;
export type HistoryLevel = (typeof HISTORY_LEVELS)[number];

export interface BackupTable {
  table: string;
  /** The primary key: the export's read order and its keyset cursor. */
  key: string[];
  /** The least history level that carries the table. */
  level: HistoryLevel;
}

const config = (table: string, key: string[] = ["id"]): BackupTable => ({ table, key, level: "none" });
const rollups = (table: string, key: string[]): BackupTable => ({ table, key, level: "rollups" });
const all = (table: string, key: string[] = ["id"]): BackupTable => ({ table, key, level: "all" });

const ROLLUP_KEY = ["org_id", "monitor_tag", "region_id", "bucket_start"];

/**
 * Every exported table, parents first: the import inserts in this order and
 * deletes in reverse. On Postgres every tenant table's `org_id` references
 * `orgs`, so `orgs` leads. A table missing from the database is skipped, so a
 * table added or dropped by a pending migration can be listed ahead of it.
 */
export const BACKUP_TABLES: readonly BackupTable[] = [
  config("orgs"),
  config("users"),
  config("org_domains"),
  config("org_members", ["org_id", "user_id"]),
  config("permissions"),
  config("roles"),
  config("roles_permissions", ["roles_id", "permissions_id"]),
  config("users_roles", ["roles_id", "users_id"]),
  config("oidc_group_role_mappings"),
  config("scim_tokens"),
  config("scim_users", ["org_id", "user_id"]),
  config("scim_groups"),
  config("scim_group_members", ["group_id", "user_id"]),
  config("user_mfa_totp", ["user_id"]),
  config("user_mfa_recovery_codes"),
  config("api_keys"),
  config("invitations"),
  config("site_data"),
  config("general_email_templates", ["org_id", "template_id"]),
  config("images"),
  config("regions"),
  config("monitors"),
  config("pages"),
  config("pages_monitors", ["page_id", "monitor_tag"]),
  config("page_domains"),
  config("component_dependencies"),
  config("monitor_rollup_settings"),
  config("monitor_region_targets"),
  config("monitor_region_overrides"),
  config("monitor_merge_policies"),
  config("monitor_source_policies"),
  config("probe_agents"),
  config("probe_region_rules"),
  config("monitor_probe_assignments"),
  config("triggers"),
  config("monitor_alerts_config"),
  config("monitor_alerts_config_monitors", ["monitor_alerts_id", "monitor_tag"]),
  config("monitor_alerts_config_triggers", ["monitor_alerts_id", "trigger_id"]),
  config("incidents"),
  config("incident_monitors"),
  config("incident_comments"),
  config("incident_postmortems"),
  config("incident_templates"),
  config("incident_roles"),
  config("monitor_alerts_v2"),
  config("monitor_alerts"),
  config("maintenances"),
  config("maintenances_events"),
  config("maintenance_monitors"),
  config("maintenance_updates"),
  config("subscriber_users"),
  config("subscriber_methods"),
  config("subscriber_subscriptions"),
  config("user_subscriptions_v2"),
  config("webhook_endpoints"),
  config("webhook_endpoint_events"),
  config("webhook_endpoint_scopes"),
  config("inbound_endpoints"),
  config("sla_targets"),
  config("sla_evaluations", ["sla_target_id"]),
  config("report_schedules"),

  rollups("rollup_state", ["org_id", "grain", "region_id"]),
  rollups("monitor_rollup_1d", ROLLUP_KEY),
  rollups("monitor_rollup_1h", ROLLUP_KEY),
  rollups("monitor_rollup_15m", ROLLUP_KEY),
  rollups("monitor_rollup_5m", ROLLUP_KEY),

  all("monitoring_data", ["monitor_tag", "region_id", "timestamp"]),
  all("rollup_dirty", ["org_id", "monitor_tag", "region_id", "hour_start"]),
  all("report_artifacts"),
  all("inbound_alerts"),
  all("audit_log"),
  all("event_outbox"),
  all("event_deliveries"),
  all("subscriptions_archive_v1"),
  all("monitor_alerts_archive_v1"),
];

/** Never exported, with the reason. */
export const SKIPPED_TABLES: Readonly<Record<string, string>> = {
  knex_migrations: "the target records its own migrations",
  knex_migrations_lock: "the target records its own migrations",
  sessions: "everyone signs in again on the restored instance",
  standby_state: "this instance's own mirror state",
  sqlite_sequence: "SQLite bookkeeping",
};

/** Postgres-only generated columns, which an insert may not name. */
export const GENERATED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  incidents: ["search_tsv"],
  incident_comments: ["search_tsv"],
};

const LEVEL_RANK: Record<HistoryLevel, number> = { none: 0, rollups: 1, all: 2 };

export function IsHistoryLevel(value: unknown): value is HistoryLevel {
  return typeof value === "string" && (HISTORY_LEVELS as readonly string[]).includes(value);
}

/** The tables an export at this level carries, in insert order. */
export function TablesFor(level: HistoryLevel): BackupTable[] {
  return BACKUP_TABLES.filter((spec) => LEVEL_RANK[spec.level] <= LEVEL_RANK[level]);
}

/** A migration's name without its extension: older installs recorded `.js`. */
export function MigrationName(name: string): string {
  const base = name.slice(name.lastIndexOf("/") + 1);
  return base.replace(/\.(ts|js|mjs|cjs)$/, "");
}

export interface ExportHeader {
  kener_export: number;
  /** The newest migration applied to the exported database. */
  schema: string;
  /** The Kener release that wrote the file. */
  version: string | null;
  dialect: string;
  /** UTC seconds. */
  created_at: number;
  history: HistoryLevel;
}

export interface ExportRowLine {
  t: string;
  r: Record<string, unknown>;
}

export interface ExportEndLine {
  end: true;
  rows: Record<string, number>;
}

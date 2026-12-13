import type { Knex } from "knex";
import { dialectOf, snapshotIsolationLevel } from "../db/capabilities.js";
import {
  EXPORT_FORMAT,
  GENERATED_COLUMNS,
  MigrationName,
  TablesFor,
  type BackupTable,
  type ExportEndLine,
  type ExportHeader,
  type HistoryLevel,
} from "./tables.js";

export interface ExportOptions {
  history: HistoryLevel;
  version: string | null;
  /** UTC seconds. */
  now: number;
  /** Rows per read; tests only. */
  pageRows?: number;
}

export interface ExportSummary {
  header: ExportHeader;
  rows: Record<string, number>;
}

/** Receives one line at a time, without the newline; awaited, so a slow file holds the export back. */
export type LineSink = (line: string) => void | Promise<void>;

const PAGE_ROWS = 5000;

type Row = Record<string, unknown>;

/**
 * A row every dialect can insert again. Postgres and MySQL hand back json
 * columns as objects and booleans as booleans, which SQLite cannot bind. A date
 * becomes UTC in SQL's own form, which SQLite writes for CURRENT_TIMESTAMP and
 * MySQL accepts; MySQL refuses the `T` and `Z` of an ISO string.
 */
export function PortableRow(row: Row): Row {
  const out: Row = {};
  for (const [column, value] of Object.entries(row)) {
    if (value instanceof Date) out[column] = value.toISOString().replace("T", " ").replace("Z", "");
    else if (typeof value === "boolean") out[column] = value ? 1 : 0;
    else if (typeof value === "bigint") out[column] = value.toString();
    else if (value !== null && typeof value === "object" && !Buffer.isBuffer(value))
      out[column] = JSON.stringify(value);
    else out[column] = value;
  }
  return out;
}

/** The newest applied migration, or null when the database was never migrated. */
export async function LatestAppliedMigration(knex: Knex | Knex.Transaction): Promise<string | null> {
  if (!(await knex.schema.hasTable("knex_migrations"))) return null;
  const rows = (await knex("knex_migrations").select("name")) as Array<{ name: string }>;
  const names = rows.map((r) => MigrationName(r.name)).sort();
  return names.length > 0 ? names[names.length - 1] : null;
}

/**
 * Writes the database as export lines.
 *
 * Configuration and records are read in one transaction, so a row never points
 * at one written after the read began (on Postgres that takes REPEATABLE READ).
 * History is read after it, page by page: it has no foreign keys, and holding a
 * SQLite read lock across gigabytes of samples would block the running instance.
 */
export async function ExportDatabase(knex: Knex, write: LineSink, options: ExportOptions): Promise<ExportSummary> {
  const schema = await LatestAppliedMigration(knex);
  if (!schema) throw new Error("This database has no Kener schema: knex_migrations is missing or empty.");

  const header: ExportHeader = {
    kener_export: EXPORT_FORMAT,
    schema,
    version: options.version,
    dialect: dialectOf(knex),
    created_at: options.now,
    history: options.history,
  };
  await write(JSON.stringify(header));

  const rows: Record<string, number> = {};
  const tables = TablesFor(options.history);
  const pageRows = options.pageRows ?? PAGE_ROWS;

  const isolationLevel = snapshotIsolationLevel(knex);
  const trx = await knex.transaction(isolationLevel ? { isolationLevel } : undefined);
  try {
    for (const spec of tables.filter((t) => t.level === "none")) {
      rows[spec.table] = await exportTable(trx, spec, write, pageRows);
    }
    await trx.commit();
  } catch (err) {
    await trx.rollback(err).catch(() => {});
    throw err;
  }
  for (const spec of tables.filter((t) => t.level !== "none")) {
    rows[spec.table] = await exportTable(knex, spec, write, pageRows);
  }

  const end: ExportEndLine = { end: true, rows };
  await write(JSON.stringify(end));
  return { header, rows };
}

async function exportTable(
  knex: Knex | Knex.Transaction,
  spec: BackupTable,
  write: LineSink,
  pageRows: number,
): Promise<number> {
  if (!(await knex.schema.hasTable(spec.table))) return 0;
  const omit = GENERATED_COLUMNS[spec.table] ?? [];
  let count = 0;
  let after: unknown[] | null = null;
  for (;;) {
    let q = knex(spec.table).select("*");
    if (after) q = q.where(afterKey(spec.key, after));
    for (const column of spec.key) q = q.orderBy(column, "asc");
    const page = (await q.limit(pageRows)) as Row[];
    for (const row of page) {
      const out = PortableRow(row);
      for (const column of omit) delete out[column];
      await write(JSON.stringify({ t: spec.table, r: out }));
    }
    count += page.length;
    if (page.length < pageRows) return count;
    const last = page[page.length - 1];
    after = spec.key.map((column) => last[column]);
  }
}

/** Rows after `after` in key order, spelled out rather than as a row value so every dialect plans it. */
function afterKey(key: string[], after: unknown[]): (w: Knex.QueryBuilder) => void {
  return (w) => {
    key.forEach((column, i) => {
      w.orWhere((inner) => {
        for (let j = 0; j < i; j++) inner.where(key[j], after[j] as Knex.Value);
        inner.where(column, ">", after[i] as Knex.Value);
      });
    });
  };
}

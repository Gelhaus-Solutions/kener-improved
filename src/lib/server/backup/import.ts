import type { Knex } from "knex";
import { needsSequenceResync } from "../db/capabilities.js";
import { LatestAppliedMigration } from "./export.js";
import {
  EXPORT_FORMAT,
  GENERATED_COLUMNS,
  IsHistoryLevel,
  MigrationName,
  TablesFor,
  type ExportEndLine,
  type ExportHeader,
  type ExportRowLine,
} from "./tables.js";

export interface ImportOptions {
  /** Passed to every knex migrate call; tests hand in their own migration source. */
  migrations?: Knex.MigratorConfig;
  log?: (message: string) => void;
}

export interface ImportSummary {
  header: ExportHeader;
  rows: Record<string, number>;
  /** The schema the database was left at. */
  schema: string;
}

// Bound parameters per statement stay under every dialect's limit (SQLite 32766).
const MAX_BINDINGS = 30000;
const MAX_CHUNK = 500;

export class ImportError extends Error {}

type Row = Record<string, unknown>;

/**
 * Restores an export into an empty database.
 *
 * The database is migrated up to the export's schema first, so the rows go into
 * the tables they came from, then the rows are written in one transaction, and
 * then the remaining migrations of this release run over them. A database that
 * is ahead of the export, or already has users, is refused untouched; a file
 * that is cut short or does not add up rolls back.
 */
export async function ImportDatabase(
  knex: Knex,
  lines: AsyncIterable<string>,
  options: ImportOptions = {},
): Promise<ImportSummary> {
  const log = options.log ?? (() => {});
  const iterator = lines[Symbol.asyncIterator]();
  const header = parseHeader(await nextLine(iterator));

  if ((await knex.schema.hasTable("users")) && (await knex("users").first("id"))) {
    throw new ImportError("The target database already has users. Import into an empty database.");
  }
  await migrateTo(knex, header.schema, options.migrations ?? {}, log);

  const tables = TablesFor(header.history);
  const order = new Map(tables.map((spec, i) => [spec.table, i]));
  const present: string[] = [];
  for (const spec of tables) if (await knex.schema.hasTable(spec.table)) present.push(spec.table);

  const rows: Record<string, number> = {};
  await knex.transaction(async (trx) => {
    for (const table of [...present].reverse()) {
      // Only non-empty tables: Postgres revokes DELETE on audit_log.
      if (await trx(table).first()) await trx(table).delete();
    }

    const columns = new Map<string, Set<string>>();
    let buffer: Row[] = [];
    let bufferTable: string | null = null;
    let position = -1;
    const flush = async () => {
      if (!bufferTable || buffer.length === 0) return;
      await insertRows(trx, bufferTable, buffer, columns);
      buffer = [];
    };

    let end: ExportEndLine | null = null;
    for (;;) {
      const raw = await nextLine(iterator);
      if (raw === null) break;
      if (raw.trim() === "") continue;
      if (end) throw new ImportError("The file goes on after its end line.");
      const line = parseLine(raw);
      if ("end" in line) {
        end = line;
        continue;
      }
      const index = order.get(line.t);
      if (index === undefined) {
        throw new ImportError(`The file has rows for "${line.t}", which a ${header.history} export does not carry.`);
      }
      if (!present.includes(line.t)) throw new ImportError(`The target database has no table "${line.t}".`);
      if (line.t !== bufferTable) {
        if (index < position) throw new ImportError(`The rows of "${line.t}" are out of order.`);
        await flush();
        bufferTable = line.t;
        position = index;
      }
      buffer.push(line.r);
      rows[line.t] = (rows[line.t] ?? 0) + 1;
      if (buffer.length >= MAX_CHUNK) await flush();
    }
    await flush();

    if (!end) throw new ImportError("The file ends before its end line: it is incomplete.");
    for (const table of new Set([...Object.keys(end.rows), ...Object.keys(rows)])) {
      if ((end.rows[table] ?? 0) !== (rows[table] ?? 0)) {
        throw new ImportError(
          `"${table}" has ${rows[table] ?? 0} rows in the file, and its end line says ${end.rows[table] ?? 0}.`,
        );
      }
    }

    if (needsSequenceResync(trx)) {
      for (const table of present) await resyncSequence(trx, table);
    }
  });
  log(`Imported ${Object.values(rows).reduce((a, b) => a + b, 0)} rows at schema ${header.schema}.`);

  const [, pending] = (await knex.migrate.list(options.migrations ?? {})) as [unknown[], unknown[]];
  if (pending.length > 0) {
    log(`Running ${pending.length} newer migration(s)...`);
    await knex.migrate.latest(options.migrations ?? {});
  }
  const schema = (await LatestAppliedMigration(knex)) ?? header.schema;
  return { header, rows, schema };
}

async function nextLine(iterator: AsyncIterator<string>): Promise<string | null> {
  const next = await iterator.next();
  return next.done ? null : next.value;
}

function parseHeader(raw: string | null): ExportHeader {
  let header: Partial<ExportHeader> | null = null;
  try {
    header = raw ? (JSON.parse(raw) as Partial<ExportHeader>) : null;
  } catch {
    header = null;
  }
  if (!header || typeof header !== "object" || !("kener_export" in header)) {
    throw new ImportError("This is not a Kener export.");
  }
  if (header.kener_export !== EXPORT_FORMAT) {
    throw new ImportError(
      `The export is in format ${String(header.kener_export)}; this release reads format ${EXPORT_FORMAT}.`,
    );
  }
  if (typeof header.schema !== "string" || header.schema === "" || !IsHistoryLevel(header.history)) {
    throw new ImportError("The export's header is incomplete.");
  }
  return header as ExportHeader;
}

function parseLine(raw: string): ExportRowLine | ExportEndLine {
  let line: unknown;
  try {
    line = JSON.parse(raw);
  } catch {
    throw new ImportError("The file has a line that is not JSON: it is damaged.");
  }
  if (line && typeof line === "object") {
    const l = line as Record<string, unknown>;
    if (l.end === true && l.rows && typeof l.rows === "object") return l as unknown as ExportEndLine;
    if (typeof l.t === "string" && l.r && typeof l.r === "object") return l as unknown as ExportRowLine;
  }
  throw new ImportError("The file has a line that is not a row: it is damaged.");
}

function migrationNames(list: unknown[]): string[] {
  return list.map((item) => {
    if (typeof item === "string") return MigrationName(item);
    const named = item as { name?: string; file?: string };
    return MigrationName(String(named.name ?? named.file ?? ""));
  });
}

/** Migrates up one step at a time until the newest applied migration is `schema`. */
async function migrateTo(
  knex: Knex,
  schema: string,
  config: Knex.MigratorConfig,
  log: (message: string) => void,
): Promise<void> {
  const [completed, pending] = (await knex.migrate.list(config)) as [unknown[], unknown[]];
  const known = [...new Set([...migrationNames(completed), ...migrationNames(pending)])].sort();
  const target = known.indexOf(schema);
  if (target === -1) {
    throw new ImportError(
      `The export was written at schema ${schema}, which this release does not know. Import it with the release that wrote it, or a newer one.`,
    );
  }

  let current = await LatestAppliedMigration(knex);
  const at = current === null ? -1 : known.indexOf(current);
  if (at > target) {
    throw new ImportError(
      `The target database is at schema ${current}, newer than the export's ${schema}. Import into an empty database.`,
    );
  }
  if (at < target) log(`Migrating the database to the export's schema ${schema}...`);
  while (current !== schema) {
    const [, ran] = (await knex.migrate.up(config)) as [number, string[]];
    if (ran.length === 0) throw new ImportError(`Could not migrate the database to schema ${schema}.`);
    current = await LatestAppliedMigration(knex);
  }
}

async function columnsOf(trx: Knex.Transaction, table: string, cache: Map<string, Set<string>>): Promise<Set<string>> {
  let columns = cache.get(table);
  if (!columns) {
    columns = new Set(Object.keys(await trx(table).columnInfo()));
    for (const column of GENERATED_COLUMNS[table] ?? []) columns.delete(column);
    cache.set(table, columns);
  }
  return columns;
}

/**
 * Inserts what the target can hold: a column only the source's dialect has
 * (a migration may skip one) is dropped, and the rest go in chunks.
 */
async function insertRows(
  trx: Knex.Transaction,
  table: string,
  rows: Row[],
  cache: Map<string, Set<string>>,
): Promise<void> {
  const columns = await columnsOf(trx, table, cache);
  const fitted = rows.map((row) => {
    const out: Row = {};
    for (const [column, value] of Object.entries(row)) if (columns.has(column)) out[column] = value;
    return out;
  });
  const size = Math.max(1, Math.min(MAX_CHUNK, Math.floor(MAX_BINDINGS / Math.max(1, columns.size))));
  for (let i = 0; i < fitted.length; i += size) await trx(table).insert(fitted.slice(i, i + size));
}

/** Points an integer `id`'s sequence past the highest id, so the next insert does not collide. */
async function resyncSequence(trx: Knex.Transaction, table: string): Promise<void> {
  const info = (await trx(table).columnInfo()) as Record<string, { type?: string }>;
  const type = info.id?.type ?? "";
  if (!/^(integer|bigint|smallint)$/i.test(type)) return;
  await trx.raw(`select setval(pg_get_serial_sequence(?, 'id'), coalesce(max(id), 1), max(id) is not null) from ??`, [
    table,
    table,
  ]);
}

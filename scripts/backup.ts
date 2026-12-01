/**
 * Export a Kener database to a file, or import one into an empty database
 * (docs/v4/setup/backup-restore).
 *
 *   node build/backup.js export <file> [--history none|rollups|all]
 *   node build/backup.js import <file>
 *
 * `npm run backup -- export <file>` from a source checkout. A file ending in
 * `.gz` is compressed.
 */

import fs from "node:fs";
import readline from "node:readline";
import zlib from "node:zlib";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import type { Writable } from "node:stream";
import knexLib from "knex";
import knexOb from "../knexfile.js";
import version from "../src/lib/version.js";
import { ExportDatabase } from "../src/lib/server/backup/export.js";
import { ImportDatabase, ImportError } from "../src/lib/server/backup/import.js";
import { HISTORY_LEVELS, IsHistoryLevel, type HistoryLevel } from "../src/lib/server/backup/tables.js";

const USAGE = `Usage:
  node build/backup.js export <file> [--history none|rollups|all]
  node build/backup.js import <file>`;

class UsageError extends Error {}

function historyArg(args: string[]): HistoryLevel {
  const index = args.indexOf("--history");
  if (index === -1) return "none";
  const value = args[index + 1];
  if (!IsHistoryLevel(value)) throw new UsageError(`--history takes ${HISTORY_LEVELS.join(", ")}.`);
  return value;
}

async function writeLine(stream: Writable, line: string): Promise<void> {
  if (!stream.write(line + "\n")) await once(stream, "drain");
}

async function runExport(file: string, history: HistoryLevel): Promise<void> {
  if (fs.existsSync(file)) throw new UsageError(`${file} exists. Export never overwrites a file.`);
  const knex = knexLib(knexOb);
  const partial = `${file}.partial`;
  try {
    const out = fs.createWriteStream(partial);
    await once(out, "open");
    const gzip = file.endsWith(".gz") ? zlib.createGzip() : null;
    const sink: Writable = gzip ?? out;
    const piped = gzip ? pipeline(gzip, out) : null;

    const summary = await ExportDatabase(knex, (line) => writeLine(sink, line), {
      history,
      version: version() ?? null,
      now: Math.floor(Date.now() / 1000),
    });
    sink.end();
    if (piped) await piped;
    else await once(out, "finish");

    fs.renameSync(partial, file);
    const total = Object.values(summary.rows).reduce((a, b) => a + b, 0);
    console.error(`Exported ${total} rows at schema ${summary.header.schema} (history: ${history}) to ${file}.`);
  } catch (err) {
    fs.rmSync(partial, { force: true });
    throw err;
  } finally {
    await knex.destroy();
  }
}

async function* fileLines(file: string): AsyncGenerator<string> {
  const input = fs.createReadStream(file);
  const stream = file.endsWith(".gz") ? input.pipe(zlib.createGunzip()) : input;
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of lines) yield line;
}

async function runImport(file: string): Promise<void> {
  if (!fs.existsSync(file)) throw new UsageError(`${file} does not exist.`);
  const knex = knexLib(knexOb);
  try {
    const summary = await ImportDatabase(knex, fileLines(file), { log: (m) => console.error(m) });
    console.error(`Done. The database is at schema ${summary.schema}.`);
  } finally {
    await knex.destroy();
  }
}

async function main(): Promise<void> {
  const [command, file, ...rest] = process.argv.slice(2);
  if (!file || file.startsWith("--")) throw new UsageError(USAGE);
  if (command === "export") return await runExport(file, historyArg(rest));
  if (command === "import") return await runImport(file);
  throw new UsageError(USAGE);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err instanceof UsageError || err instanceof ImportError ? err.message : err);
    process.exit(1);
  },
);

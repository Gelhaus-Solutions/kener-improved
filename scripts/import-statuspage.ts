/**
 * Imports a Statuspage page into one Kener org (KENER-99).
 *
 * `npm run import:statuspage -- <export.json> [--org 1] [--apply]`
 * `STATUSPAGE_API_KEY=... npm run import:statuspage -- --page-id <id> [--save export.json] [--apply]`
 *
 * A dry run unless `--apply` is given: it prints what would be created, what is
 * already imported, and everything that cannot be carried over. Running it again
 * skips what an earlier run wrote, so it can be re-run after fixing that list.
 *
 * The API key is read from the environment, never from an argument, so it is not
 * in the process list or the shell history. Subscribers are not imported.
 *
 * Other flags: `--page-path <path>` and `--page-title <title>` choose the Kener
 * page the components are added to (an existing path is reused), `--no-page`
 * adds no page.
 */

import { writeFile } from "node:fs/promises";
import knexOb from "../knexfile.js";
import db from "../src/lib/server/db/db.js";
import { runWithOrg } from "../src/lib/server/db/orgContext.js";
import { MAX_BACKFILL_ROWS, MAX_BACKFILL_WINDOW_SECONDS } from "../src/lib/server/incidents/backfill.js";
import {
  ImportInputError,
  defaultPage,
  fetchStatuspage,
  normaliseStatuspage,
  readExportFile,
  runStatuspageImport,
} from "../src/lib/server/importers/statuspage/index.js";
import { kenerStore, kenerWriter } from "../src/lib/server/importers/statuspage/writer.js";

const VALUE_FLAGS = new Set(["--org", "--page-id", "--save", "--page-path", "--page-title"]);

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function value(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function main(): Promise<number> {
  const file = process.argv.slice(2).find((arg, i, all) => !arg.startsWith("--") && !VALUE_FLAGS.has(all[i - 1] ?? ""));
  const pageId = value("page-id");
  if (!file && !pageId) {
    console.error("Give an export file, or --page-id with STATUSPAGE_API_KEY in the environment.");
    return 2;
  }

  let source;
  if (file) {
    source = await readExportFile(file);
  } else {
    const apiKey = process.env.STATUSPAGE_API_KEY;
    if (!apiKey) throw new ImportInputError("Set STATUSPAGE_API_KEY in the environment");
    const raw = await fetchStatuspage(apiKey, pageId!);
    const save = value("save");
    if (save) await writeFile(save, JSON.stringify(raw, null, 2), { mode: 0o600 });
    source = normaliseStatuspage(raw);
  }

  console.log(`\n=== import:statuspage (${knexOb.databaseType}) ===`);

  const orgIds: number[] = await db.getActiveOrgIds();
  const requested = value("org") ? parseInt(value("org")!, 10) : undefined;
  const orgId = requested ?? (orgIds.length === 1 ? orgIds[0] : undefined);
  if (orgId === undefined || !orgIds.includes(orgId)) {
    console.error(`Name the organisation with --org <id>. Active: ${orgIds.join(", ") || "none"}.`);
    await db.close();
    return 2;
  }

  const base = defaultPage(source.data);
  const page = flag("no-page")
    ? null
    : {
        path: value("page-path") ?? base.path,
        title: value("page-title") ?? base.title,
        header: value("page-title") ?? base.header,
      };

  const outcome = await runWithOrg(orgId, async () => {
    const org = await db.getOrgById(orgId);
    const existingTags = new Set<string>((await db.getMonitors({})).map((m: { tag: string }) => m.tag));
    return await runStatuspageImport({
      data: source.data,
      readNotes: source.notes,
      apply: flag("apply"),
      tagPrefix: org?.tag_prefix ?? "",
      existingTags,
      page,
      limits: { maxWindowSeconds: MAX_BACKFILL_WINDOW_SECONDS, maxRows: MAX_BACKFILL_ROWS },
      writer: kenerWriter,
      store: kenerStore,
    });
  });

  console.log(`\n  org ${orgId}\n\n${outcome.report}\n`);
  await db.close();
  return outcome.ok ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch(async (error) => {
    console.error(error instanceof ImportInputError ? error.message : error);
    await db.close();
    process.exit(1);
  });

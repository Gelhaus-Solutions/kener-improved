/**
 * Declarative configuration (docs/v4/setup/config-as-code): plan, apply or check a file of monitors, groups and
 * pages against a running Kener through its API. One organisation per API key.
 *
 *   node build/config.js plan  <file> [--json]
 *   node build/config.js apply <file> [--prune | --release] [--dry-run] [--json]
 *   node build/config.js drift <file> [--json]
 *
 * KENER_URL and KENER_API_KEY (monitors and pages, read and write) come from the environment, never an argument.
 * Exit 0: nothing to do. Exit 2: plan has changes, or drift found. Exit 1: an error.
 * `npm run config -- plan <file>` from a source checkout.
 */

import fs from "node:fs";
import { applyPlan } from "../src/lib/server/config/apply.js";
import { HttpConfigClient } from "../src/lib/server/config/client.js";
import { DeclarationError, parseDeclaration } from "../src/lib/server/config/declaration.js";
import { buildPlan, driftOf, hasChanges, type OrphanMode } from "../src/lib/server/config/plan.js";
import { formatDrift, formatPlan, planJson } from "../src/lib/server/config/report.js";

const USAGE = `Usage:
  node build/config.js plan  <file> [--json]
  node build/config.js apply <file> [--prune | --release] [--dry-run] [--json]
  node build/config.js drift <file> [--json]

Environment: KENER_URL, KENER_API_KEY`;

class UsageError extends Error {}

function parseArgs(argv: string[]) {
  const [command, file, ...flags] = argv;
  if (!["plan", "apply", "drift"].includes(command ?? "")) throw new UsageError(USAGE);
  if (!file || file.startsWith("--")) throw new UsageError(USAGE);
  const known = command === "apply" ? ["--prune", "--release", "--dry-run", "--json"] : ["--json"];
  const bad = flags.find((f) => !known.includes(f));
  if (bad) throw new UsageError(`${bad} is not an option of ${command}.\n${USAGE}`);
  if (flags.includes("--prune") && flags.includes("--release"))
    throw new UsageError("--prune and --release exclude each other.");
  const orphans: OrphanMode = flags.includes("--prune") ? "prune" : flags.includes("--release") ? "release" : "report";
  return {
    command: command as "plan" | "apply" | "drift",
    file,
    orphans,
    dryRun: flags.includes("--dry-run"),
    json: flags.includes("--json"),
  };
}

function client(): HttpConfigClient {
  const url = process.env.KENER_URL;
  const key = process.env.KENER_API_KEY;
  if (!url) throw new UsageError("KENER_URL is not set.");
  if (!key) throw new UsageError("KENER_API_KEY is not set.");
  return new HttpConfigClient(url, key);
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const declaration = parseDeclaration(fs.readFileSync(args.file, "utf8"));
  const kener = client();
  const plan = buildPlan(declaration, await kener.live(), args.orphans);
  const print = (text: string, json: unknown) => console.log(args.json ? JSON.stringify(json, null, 2) : text);

  if (args.command === "drift") {
    print(formatDrift(plan), planJson(plan));
    return driftOf(plan).length > 0 ? 2 : 0;
  }
  if (args.command === "plan" || args.dryRun) {
    print(formatPlan(plan), planJson(plan));
    return plan.problems.length > 0 ? 1 : hasChanges(plan) ? 2 : 0;
  }

  if (plan.problems.length > 0) {
    print(formatPlan(plan), planJson(plan));
    return 1;
  }
  const result = await applyPlan(plan, kener, (item) => {
    if (!args.json) console.error(`${item.action} ${item.kind} ${item.key}`);
  });
  if (args.json) {
    console.log(
      JSON.stringify({
        done: result.done.map(({ kind, key, action }) => ({ kind, key, action })),
        failed: result.failed && {
          kind: result.failed.item.kind,
          key: result.failed.item.key,
          message: result.failed.message,
        },
        skipped: result.skipped.map(({ kind, key, action }) => ({ kind, key, action })),
      }),
    );
  } else {
    console.error(`Applied ${result.done.length}.`);
    if (result.failed) {
      console.error(`Failed at ${result.failed.item.kind} ${result.failed.item.key}: ${result.failed.message}`);
      console.error(
        `Not tried: ${result.skipped.length}. Run it again once the cause is fixed; what was applied stays.`,
      );
    }
  }
  return result.failed ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    if (err instanceof DeclarationError)
      console.error(`The file is not valid:\n${err.problems.map((p) => `  ${p}`).join("\n")}`);
    else console.error(err instanceof UsageError ? err.message : `Error: ${(err as Error).message}`);
    process.exitCode = 1;
  },
);

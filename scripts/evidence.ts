/**
 * Build or check an audit evidence archive (J5).
 *
 *   node build/evidence.js export --org <slug|id> --from 2026-01-01 --to 2026-04-01 [options] [--out <file>]
 *   node build/evidence.js verify <file> [--public-key <file>]
 *
 * `npm run evidence -- export ...` from a source checkout.
 *
 * export options:
 *   --page <slug>                 scope to a status page (shorthand for --scope-type PAGE --scope-ref <slug>)
 *   --scope-type ALL|PAGE|MONITOR|CATEGORY, --scope-ref <ref>
 *   --grain 5m|15m|1h|1d          bucket size of uptime-buckets.csv (default 1d)
 *   --count-maintenance           count maintenance windows in attainment instead of excluding them
 *   --degraded-as-down            count DEGRADED as down
 *   --sign-key <file>             Ed25519 private key (PEM); defaults to $KENER_EVIDENCE_SIGNING_KEY_FILE
 *   --out <file>                  default evidence-<scope>-<from>-<to>.tar.gz in the current directory
 */

import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import db from "../src/lib/server/db/db.js";
import { runWithOrg } from "../src/lib/server/db/orgContext.js";
import { flushAuditLog } from "../src/lib/server/audit/writer.js";
import { auditEvidenceExport } from "../src/lib/server/audit/events.js";
import { ReportUnavailableError } from "../src/lib/server/reports/reportData.js";
import { archiveStream, createEvidenceArchive } from "../src/lib/server/evidence/bundle.js";
import { gatherEvidence } from "../src/lib/server/evidence/source.js";
import {
  EvidenceRequestError,
  evidenceFilename,
  parseEvidenceRequest,
  signingKeyFromEnv,
} from "../src/lib/server/evidence/request.js";
import { loadPrivateKey, loadPublicKey } from "../src/lib/server/evidence/sign.js";
import { verifyArchive } from "../src/lib/server/evidence/verify.js";

const USAGE = `Usage:
  node build/evidence.js export --org <slug|id> --from <date> --to <date> [--page <slug>] [--scope-type T --scope-ref R]
                                [--grain 1d] [--count-maintenance] [--degraded-as-down] [--sign-key <file>] [--out <file>]
  node build/evidence.js verify <file> [--public-key <file>]`;

class UsageError extends Error {}

const FLAGS_WITH_VALUE = new Set([
  "--org",
  "--from",
  "--to",
  "--page",
  "--scope-type",
  "--scope-ref",
  "--grain",
  "--sign-key",
  "--out",
  "--public-key",
]);

function parseFlags(args: string[]): { positional: string[]; values: Map<string, string>; switches: Set<string> } {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
    } else if (FLAGS_WITH_VALUE.has(arg)) {
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value.\n${USAGE}`);
      values.set(arg, value);
    } else if (arg === "--count-maintenance" || arg === "--degraded-as-down") {
      switches.add(arg);
    } else {
      throw new UsageError(`Unknown option ${arg}.\n${USAGE}`);
    }
  }
  return { positional, values, switches };
}

async function resolveOrg(value: string | undefined): Promise<number> {
  if (value !== undefined) {
    const org = /^\d+$/.test(value) ? await db.getOrgById(Number(value)) : await db.getOrgBySlug(value);
    if (!org) throw new UsageError(`No organisation "${value}".`);
    return org.id;
  }
  const ids = await db.getActiveOrgIds();
  if (ids.length === 1) return ids[0];
  throw new UsageError(`This instance has ${ids.length} organisations; name one with --org.`);
}

async function runExport(args: string[]): Promise<void> {
  const { positional, values, switches } = parseFlags(args);
  if (positional.length > 0) throw new UsageError(USAGE);

  const page = values.get("--page");
  const query = new Map<string, string>([
    ["from", values.get("--from") ?? ""],
    ["to", values.get("--to") ?? ""],
  ]);
  if (page) {
    query.set("scope_type", "PAGE");
    query.set("scope_ref", page);
  } else {
    if (values.has("--scope-type")) query.set("scope_type", values.get("--scope-type")!);
    if (values.has("--scope-ref")) query.set("scope_ref", values.get("--scope-ref")!);
  }
  if (values.has("--grain")) query.set("grain", values.get("--grain")!);
  if (switches.has("--count-maintenance")) query.set("exclude_maintenance", "0");
  if (switches.has("--degraded-as-down")) query.set("degraded_counts_as_bad", "1");

  const request = parseEvidenceRequest({ get: (name) => query.get(name) || null });
  const keyFile = values.get("--sign-key");
  const privateKey = keyFile ? loadPrivateKey(keyFile) : signingKeyFromEnv();
  const orgId = await resolveOrg(values.get("--org"));
  const out = values.get("--out") ?? evidenceFilename(request);
  if (fs.existsSync(out)) throw new UsageError(`${out} exists. Export never overwrites a file.`);

  const partial = `${out}.partial`;
  await runWithOrg(orgId, async () => {
    auditEvidenceExport({}, null, {
      from: request.from,
      to: request.to,
      scopeType: request.scopeType,
      scopeRef: request.scopeRef,
    });
    const data = await gatherEvidence(request, Math.floor(Date.now() / 1000));
    const archive = await createEvidenceArchive(data, { privateKey });
    try {
      await pipeline(archiveStream(archive), fs.createWriteStream(partial));
      fs.renameSync(partial, out);
    } catch (error) {
      fs.rmSync(partial, { force: true });
      throw error;
    }
    const warnings = archive.limitations.filter((l) => l.severity === "warning").length;
    console.error(
      `Wrote ${out}: ${archive.manifest.files.length} files, ${privateKey ? "signed" : "hashed only (no signing key)"}, ${warnings} warning(s) in cover.md.`,
    );
  });
}

async function runVerify(args: string[]): Promise<number> {
  const { positional, values } = parseFlags(args);
  if (positional.length !== 1) throw new UsageError(USAGE);
  const [file] = positional;
  if (!fs.existsSync(file)) throw new UsageError(`${file} does not exist.`);
  const keyFile = values.get("--public-key");
  const result = await verifyArchive(fs.createReadStream(file), keyFile ? loadPublicKey(keyFile) : null);

  console.log(`${result.files} file(s) in the manifest.`);
  const signature =
    result.signature === "valid"
      ? `valid (key ${result.signingKeyId})`
      : result.signature === "unchecked"
        ? `present (key ${result.signingKeyId}), not checked: pass --public-key`
        : result.signature === "invalid"
          ? "INVALID"
          : "none: hashes only";
  console.log(`Signature: ${signature}`);
  for (const problem of result.problems) console.log(`Problem: ${problem}`);
  console.log(result.ok ? "OK" : "FAILED");
  return result.ok ? 0 : 1;
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "export") {
    try {
      await runExport(rest);
      return 0;
    } finally {
      await flushAuditLog();
      await db.close();
    }
  }
  if (command === "verify") return await runVerify(rest);
  throw new UsageError(USAGE);
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(
      err instanceof UsageError || err instanceof EvidenceRequestError || err instanceof ReportUnavailableError
        ? err.message
        : err,
    );
    process.exit(1);
  },
);

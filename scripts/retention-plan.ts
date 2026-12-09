/**
 * Prints what tonight's retention sweep would delete, and deletes nothing (F6c).
 *
 * `npm run retention:plan [-- --apply]`
 *
 * The nightly scheduler already does this. This exists because retention is the
 * one operation in the data layer that **cannot be undone** - every other
 * mistake in this cycle is repaired by recomputing a bucket - so there has to be
 * a way to look before it runs.
 *
 * `--apply` runs it for real, for the case where an operator has just shortened
 * retention and wants the space back now rather than at midnight.
 *
 * One pass for the instance, as the nightly job runs it: the policy is the
 * instance's and the sweep reaches every org's rows (KENER-33).
 */

import knexOb from "../knexfile.js";
import db from "../src/lib/server/db/db.js";
import { runAcrossOrgs } from "../src/lib/server/db/orgContext.js";
import { GetNowTimestampUTC } from "../src/lib/server/tool.js";
import { describeCoverage, effectivePolicy, runRetention } from "../src/lib/server/services/retention.js";
import type { DataRetentionPolicy } from "../src/lib/types/site.js";

const formatDays = (days: number) => (days === 0 ? "forever" : `${days} days`);
const formatCutoff = (cutoff: number | null) =>
  cutoff === null ? "never" : new Date(cutoff * 1000).toISOString().slice(0, 10);

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");

  console.log(`\n=== retention:${apply ? "apply" : "plan"} (${knexOb.databaseType}) ===`);
  if (apply) console.log("  APPLYING. This deletes data.\n");

  await runAcrossOrgs(async () => {
    const nowTs = GetNowTimestampUTC();

    const stored = await db.getSiteDataByKey("dataRetentionPolicy");
    let policy: DataRetentionPolicy = { enabled: true, retentionDays: 90 };
    if (stored?.value) {
      try {
        policy = { ...policy, ...(JSON.parse(stored.value) as Partial<DataRetentionPolicy>) };
      } catch {
        console.warn("  dataRetentionPolicy will not parse; using defaults");
      }
    }

    const { effective, clamped } = effectivePolicy(policy);
    console.log(`\n  ${policy.enabled ? "enabled" : "DISABLED"}`);
    console.log(
      `    raw ${formatDays(effective.retentionDays)}, 5m ${formatDays(effective.rollup5mRetentionDays)}, ` +
        `1h ${formatDays(effective.rollup1hRetentionDays)}, 1d ${formatDays(effective.rollup1dRetentionDays)}`,
    );
    for (const note of clamped) console.log(`    adjusted: ${note}`);

    const coverage = describeCoverage(effective, 365);
    console.log(
      `    bar coverage: every timezone ${formatDays(coverage.allTimezonesDays)}, ` +
        `whole-hour ${formatDays(coverage.wholeHourTimezonesDays)}, UTC ${formatDays(coverage.utcDays)}`,
    );

    if (!policy.enabled) {
      console.log("    retention is disabled; nothing would be removed");
      return;
    }

    const run = await runRetention(policy, nowTs, !apply);
    for (const stage of run.stages) {
      if (stage.skipped) {
        const marker = stage.skipped === "kept forever" ? "     " : "  !! ";
        console.log(`  ${marker}${stage.label.padEnd(4)} skipped - ${stage.skipped}`);
        continue;
      }
      const partitions =
        stage.partitionsToDrop.length > 0 ? `, ${stage.partitionsToDrop.length} partition(s) dropped whole` : "";
      const count = apply ? stage.rowsDeleted : stage.rowsToDelete;
      console.log(
        `       ${stage.label.padEnd(4)} ${String(count).padStart(12)} row(s) before ${formatCutoff(stage.cutoff)}${partitions}`,
      );
      for (const name of stage.partitionsToDrop) console.log(`              ${name}`);
      for (const hold of stage.held) {
        const from = hold.deletedBefore === null ? "all" : `from ${formatCutoff(hold.deletedBefore)}`;
        console.log(`    !! org ${hold.orgId}: samples ${from} kept - ${hold.reason}`);
      }
    }
  });

  console.log(apply ? "\nDone.\n" : "\nNothing was deleted. Re-run with --apply to do it for real.\n");
  await db.close();
}

main().catch(async (error) => {
  console.error(error);
  try {
    await db.close();
  } catch {
    // Already closing, or never opened.
  }
  process.exit(1);
});

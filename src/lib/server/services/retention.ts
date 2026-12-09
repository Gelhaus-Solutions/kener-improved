import db from "../db/db.js";
import type { Knex } from "knex";
import type { DataRetentionPolicy } from "../../types/site.js";
import { ROLLUP_TABLES, type RollupGrain } from "../types/db.js";
import { MERGED_REGION_ID } from "../db/regions.js";
import { ROLLUP_LAG_SECONDS } from "./rollupEngine.js";
import { dropPartition, isPartitioned, partitionsEntirelyBefore } from "../db/partitions.js";
import { runAcrossOrgs, runWithOrg } from "../db/orgContext.js";

/**
 * Per-grain retention, and the guard that keeps it from destroying history (F6c).
 *
 * **This is the item the whole data layer was built to reach.** Before it, raw
 * `monitoring_data` had to be kept for as long as the longest bar anybody wanted
 * to see, because the bar was computed by scanning it. Now the bar is served
 * from rollups, so raw can be kept for weeks while the hourly and daily grains
 * carry the years - and raw is by an enormous margin the biggest table in the
 * schema.
 *
 * **It also fixes a silent bug.** `retentionDays` defaults to 90 while a page's
 * history is configurable up to `STATUS_HISTORY_DAYS_MAX` (365). Today a
 * 365-day bar is quietly truncated at 90 with nothing said. `describeCoverage`
 * turns that into a number the admin screen can show.
 *
 * **The guard that matters more than any of it.** Raw samples are only deleted
 * once the rollups computed from them are complete and sealed past them, org by
 * org.
 * A rollup worker that has been stuck for a week, with retention still running
 * nightly, would otherwise delete history nobody has summarised yet - and unlike
 * every other failure in this cycle, that one cannot be repaired by recomputing.
 */

/**
 * The shortest raw retention that is safe, whatever an operator types.
 *
 * The read path reads raw rows for everything above the rollup watermark, so
 * raw history shorter than the scheduler's lag would leave a hole in today's
 * bucket. Seven days rather than the two the arithmetic demands, because the
 * other consumers of raw data - the confirmation threshold's lookback, incident
 * metrics' true-outage-start walk - also reach backwards, and a week is the
 * smallest number that does not require auditing all of them.
 */
export const MIN_RAW_RETENTION_DAYS = Math.max(7, Math.ceil(ROLLUP_LAG_SECONDS / 86400) + 1);

const DAY = 86400;

/** Deleting a day at a time, so no statement ever locks a multi-million-row range. */
const DELETE_WINDOW_SECONDS = DAY;

export interface RetentionStage {
  label: string;
  table: string;
  /** Rows before this are deleted. Null means "keep forever". */
  cutoff: number | null;
  partitionsToDrop: string[];
  rowsToDelete: number;
  rowsDeleted: number;
  /** Set when the stage did nothing, and why. Always logged. */
  skipped: string | null;
  /** Orgs whose raw samples this stage keeps, wholly or in part. Raw only. */
  held: RetentionHold[];
}

/** An org whose raw samples are kept because its rollups have not caught up. */
export interface RetentionHold {
  orgId: number;
  reason: string;
  /** Its raw rows before this are deleted all the same; null keeps every one. */
  deletedBefore: number | null;
}

export interface RetentionRun {
  dryRun: boolean;
  stages: RetentionStage[];
  /** Applied policy after clamping, so a caller can report what actually ran. */
  effective: Required<Omit<DataRetentionPolicy, "enabled">> & { enabled: boolean };
  clamped: string[];
}

/**
 * Applies the floor and the ordering, and says what it changed.
 *
 * Clamped rather than rejected: an operator who asks for three days of raw is
 * asking for something reasonable that happens to be unsafe, and the useful
 * response is to keep the safe minimum and tell them, not to refuse the form.
 */
export function effectivePolicy(policy: DataRetentionPolicy): {
  effective: RetentionRun["effective"];
  clamped: string[];
} {
  const clamped: string[] = [];

  let raw = Math.floor(Number(policy.retentionDays) || 90);
  if (raw < MIN_RAW_RETENTION_DAYS) {
    clamped.push(`raw retention raised from ${raw} to the ${MIN_RAW_RETENTION_DAYS}-day minimum`);
    raw = MIN_RAW_RETENTION_DAYS;
  }

  const grain = (value: number | undefined, fallback: number): number => {
    const days = value === undefined || value === null ? fallback : Math.floor(Number(value));
    return Number.isFinite(days) && days >= 0 ? days : fallback;
  };

  let fiveMinute = grain(policy.rollup5mRetentionDays, 400);
  let quarterHour = grain(policy.rollup15mRetentionDays, 400);
  let hourly = grain(policy.rollup1hRetentionDays, 1095);
  const daily = grain(policy.rollup1dRetentionDays, 0);

  // A grain kept for less time than the raw samples under it is pointless: the
  // read path would fall back to raw for a window the rollups had already
  // dropped, which is slower and produces the same answer.
  if (fiveMinute !== 0 && fiveMinute < raw) {
    clamped.push(`5m retention raised from ${fiveMinute} to ${raw} to match raw`);
    fiveMinute = raw;
  }
  // The ladder is raw <= 5m <= 15m <= 1h. Each grain kept at least as long as
  // the finer one below it, because a coarse grain that expires first sends the
  // read path down to a finer grain it has to scan more of, for the same answer.
  if (quarterHour !== 0 && quarterHour < fiveMinute) {
    clamped.push(`15m retention raised from ${quarterHour} to ${fiveMinute} to match the 5m grain`);
    quarterHour = fiveMinute;
  }
  if (hourly !== 0 && hourly < quarterHour) {
    clamped.push(`1h retention raised from ${hourly} to ${quarterHour} to match the 15m grain`);
    hourly = quarterHour;
  }

  return {
    effective: {
      enabled: policy.enabled,
      retentionDays: raw,
      rollup5mRetentionDays: fiveMinute,
      rollup15mRetentionDays: quarterHour,
      rollup1hRetentionDays: hourly,
      rollup1dRetentionDays: daily,
    },
    clamped,
  };
}

export interface CoverageReport {
  /** Longest bar every viewer can be served, whatever their timezone. */
  allTimezonesDays: number;
  /** Longest bar for a whole-hour offset, which is most viewers. */
  wholeHourTimezonesDays: number;
  /** Longest bar for a UTC viewer. */
  utcDays: number;
  /** True when a page is configured to show more history than retention keeps. */
  truncated: boolean;
  longestConfiguredBarDays: number;
}

/**
 * What length of bar the current policy can actually serve, per viewer.
 *
 * Three numbers rather than one, because the answer genuinely differs by
 * timezone: a Kolkata viewer's day boundaries are 19,800 seconds past a UTC day,
 * so their bar is bounded by the finest grain that divides that offset while a
 * UTC viewer's is bounded by the daily grain. Reporting one number would mean
 * reporting the wrong one for somebody.
 *
 * **Since KENER-124 the "all timezones" grain is `15m`, not `5m`.** 900 divides
 * every IANA offset in use, including :30 and :45, so an offset viewer is served
 * from the quarter-hour grain and bounded by its retention. The 5m grain is
 * still the floor beneath it - a grain kept longer than the one below it cannot
 * help, which is what the clamping in `effectivePolicy` guarantees - so taking
 * the max of the two is what keeps this honest if an operator sets 5m longer
 * than 15m.
 */
export function describeCoverage(
  effective: RetentionRun["effective"],
  longestConfiguredBarDays: number,
): CoverageReport {
  const forever = Number.MAX_SAFE_INTEGER;
  const asDays = (days: number) => (days === 0 ? forever : days);

  const utc = Math.max(asDays(effective.rollup1dRetentionDays), asDays(effective.rollup1hRetentionDays));
  const wholeHour = Math.max(asDays(effective.rollup1hRetentionDays), asDays(effective.rollup15mRetentionDays));
  const all = Math.max(asDays(effective.rollup15mRetentionDays), asDays(effective.rollup5mRetentionDays));

  return {
    allTimezonesDays: all === forever ? 0 : all,
    wholeHourTimezonesDays: wholeHour === forever ? 0 : wholeHour,
    utcDays: utc === forever ? 0 : utc,
    // The worst case is the one that matters: a page is truncated if *any*
    // viewer would see less than it advertises.
    truncated: all !== forever && longestConfiguredBarDays > all,
    longestConfiguredBarDays,
  };
}

/**
 * How far the current org's rollups have caught up, when not past the cutoff.
 *
 * Null when every grain is backfilled and watermarked past the cutoff. Otherwise
 * the point before which its raw rows are summarised (null when none are) and
 * why, because this is the check whose failure has to end up in a log an
 * operator will actually read.
 *
 * Runs inside the org's own context: `rollup_state` holds one row per org,
 * grain and region, and `getRollupRegionIds` lists that org's regions, exactly
 * what the rollup scheduler advances for it (KENER-33).
 */
async function rollupLag(cutoff: number): Promise<{ bound: number | null; reason: string } | null> {
  // **Every region, not just the merged one (F6d).** This is the guard that
  // stands between the retention sweep and permanent data loss, and until F6d
  // only region 0 was rolled up, so checking only region 0 was the whole truth.
  // It stopped being the whole truth the moment probe regions started getting
  // buckets: region 0 being caught up says nothing about whether a probe's
  // samples have been rolled up yet, and deleting them on region 0's word would
  // destroy history that was never summarised.
  //
  // Cheap, and it cannot deadlock: `getRollupRegionIds` returns the same set the
  // scheduler advances every five minutes, retired regions included, precisely
  // so that a silent region's watermark keeps moving rather than blocking
  // deletion for good.
  const regionIds = await db.getRollupRegionIds();

  let bound = cutoff;
  let reason: string | null = null;
  for (const regionId of regionIds) {
    const where = regionId === MERGED_REGION_ID ? "" : ` for region ${regionId}`;
    for (const grain of ["5m", "15m", "1h", "1d"] as RollupGrain[]) {
      const state = await db.getRollupState(grain, regionId);
      if (!state) return { bound: null, reason: `the ${grain} rollups have never run${where}` };
      if (!state.backfill_complete)
        return { bound: null, reason: `the ${grain} rollup backfill has not finished${where}` };
      if (state.watermark_ts === null) return { bound: null, reason: `the ${grain} rollups have no watermark${where}` };
      const watermark = Number(state.watermark_ts);
      if (watermark < bound) {
        bound = watermark;
        const behind = Math.round((cutoff - watermark) / DAY);
        reason = `the ${grain} rollup watermark is ${behind} day(s) behind the retention cutoff${where}`;
      }
    }
  }
  return reason === null ? null : { bound, reason };
}

/**
 * Every org whose raw samples before `cutoff` may not all go, and how far each may.
 *
 * Per org, every org, suspended ones included (KENER-33). The sweep reaches
 * every org's rows, so one org's rollups being current says nothing about
 * another's: a guard read once would delete a lagging org's unsummarised
 * samples on a neighbour's word. A suspended org's rollups stop where it was
 * suspended; its samples up to there are summarised and go, the rest stay.
 */
async function rawHolds(knex: Knex, cutoff: number): Promise<RetentionHold[]> {
  const holds: RetentionHold[] = [];
  for (const org of await db.getAllOrgs()) {
    const lag = await runWithOrg(org.id, () => rollupLag(cutoff));
    if (!lag) continue;
    // Nothing in the window it would keep: holding it would only stop
    // partitions being dropped whole.
    const kept = knex("monitoring_data").where("org_id", org.id).andWhere("timestamp", "<", cutoff);
    if (lag.bound !== null) kept.andWhere("timestamp", ">=", lag.bound);
    if (!(await kept.first("timestamp"))) continue;
    holds.push({ orgId: org.id, reason: lag.reason, deletedBefore: lag.bound });
  }
  return holds;
}

/** Narrows a sweep's queries to some orgs' rows; the identity for all of them. */
type Scope = (query: Knex.QueryBuilder) => Knex.QueryBuilder;
const everyRow: Scope = (query) => query;

/** The oldest timestamp in a table, or null when it is empty. */
async function oldestTimestamp(knex: Knex, table: string, column: string, scope: Scope): Promise<number | null> {
  const row = (await scope(knex(table)).min({ lo: column }).first()) as { lo?: number | string | null } | undefined;
  if (!row || row.lo === null || row.lo === undefined) return null;
  return Number(row.lo);
}

/**
 * On a partitioned Postgres table, drops every partition that lies entirely
 * before `before`. Instant, and it reclaims the disk immediately - the whole
 * reason B1a's conversion script exists. A dry run only names them.
 */
async function dropPartitionsBefore(knex: Knex, table: string, before: number, dryRun: boolean): Promise<string[]> {
  if (!(await isPartitioned(knex, table))) return [];
  const names = (await partitionsEntirelyBefore(knex, table, before)).map((partition) => partition.name);
  if (!dryRun) {
    for (const name of names) {
      await dropPartition(knex, name);
      console.log(`Retention: dropped partition ${name}`);
    }
  }
  return names;
}

/**
 * Deletes the rows in `scope` before `cutoff`, one day at a time.
 *
 * Never a single unbounded `DELETE`: on a table with years of history that is
 * one statement holding a lock over millions of rows, which is the failure
 * `20260831120000_monitoring_data_autovacuum.ts` was written to survive rather
 * than to cause.
 *
 * The count is taken *after* any partition drops, which means it says two
 * different things in the two modes - and both are the useful one. In a dry run
 * nothing was dropped, so it is every row the stage would remove. In a real run
 * the dropped partitions are already gone, so it is the remainder still to be
 * deleted row by row, and the partitions are reported by name beside it.
 */
async function deleteRowsBefore(
  knex: Knex,
  table: string,
  column: string,
  cutoff: number,
  dryRun: boolean,
  scope: Scope,
): Promise<{ rowsToDelete: number; rowsDeleted: number }> {
  const countRow = (await scope(knex(table)).where(column, "<", cutoff).count("* as c").first()) as
    | { c?: number | string }
    | undefined;
  let remaining = Number(countRow?.c ?? 0);
  const rowsToDelete = remaining;

  if (dryRun || remaining === 0) return { rowsToDelete, rowsDeleted: 0 };

  let rowsDeleted = 0;
  let cursor = await oldestTimestamp(knex, table, column, scope);
  while (cursor !== null && cursor < cutoff && remaining > 0) {
    const windowEnd = Math.min(cursor + DELETE_WINDOW_SECONDS, cutoff);
    const removed = await scope(knex(table)).where(column, ">=", cursor).andWhere(column, "<", windowEnd).del();
    rowsDeleted += removed;
    remaining -= removed;
    cursor = windowEnd;
  }
  return { rowsToDelete, rowsDeleted };
}

/**
 * Deletes a table's rows before `cutoff`: whole partitions first, where it can,
 * then the remainder a day at a time. The boundary partition always has a
 * remainder, and unpartitioned tables have nothing else.
 */
async function sweepTable(
  knex: Knex,
  table: string,
  column: string,
  cutoff: number,
  dryRun: boolean,
): Promise<{ partitionsToDrop: string[]; rowsToDelete: number; rowsDeleted: number }> {
  const partitionsToDrop = await dropPartitionsBefore(knex, table, cutoff, dryRun);
  return { partitionsToDrop, ...(await deleteRowsBefore(knex, table, column, cutoff, dryRun, everyRow)) };
}

/**
 * The raw stage: every org's samples before `cutoff`, except what a held org's
 * rollups have not summarised yet.
 *
 * Orgs that are caught up go in one sweep, as before. A held org's rows go only
 * up to its own watermark, in a sweep of its own, and a partition is dropped
 * whole only when it lies before every held org's watermark too: it holds every
 * org's rows.
 */
async function sweepRaw(
  knex: Knex,
  cutoff: number,
  holds: RetentionHold[],
  dryRun: boolean,
): Promise<{ partitionsToDrop: string[]; rowsToDelete: number; rowsDeleted: number }> {
  const partitionBound = holds.reduce(
    (lo, hold) => (hold.deletedBefore === null ? -Infinity : Math.min(lo, hold.deletedBefore)),
    cutoff,
  );
  const partitionsToDrop = Number.isFinite(partitionBound)
    ? await dropPartitionsBefore(knex, "monitoring_data", partitionBound, dryRun)
    : [];

  const heldIds = holds.map((hold) => hold.orgId);
  const caughtUp: Scope = (query) =>
    heldIds.length === 0 ? query : query.where((q) => q.whereNotIn("org_id", heldIds).orWhereNull("org_id"));
  const total = await deleteRowsBefore(knex, "monitoring_data", "timestamp", cutoff, dryRun, caughtUp);

  for (const hold of holds) {
    if (hold.deletedBefore === null) continue;
    const own: Scope = (query) => query.where("org_id", hold.orgId);
    const part = await deleteRowsBefore(knex, "monitoring_data", "timestamp", hold.deletedBefore, dryRun, own);
    total.rowsToDelete += part.rowsToDelete;
    total.rowsDeleted += part.rowsDeleted;
  }
  return { partitionsToDrop, ...total };
}

/**
 * Runs, or describes, the instance's retention sweep, across every org.
 *
 * `dryRun` writes nothing and is what the admin screen and the operator script
 * call. The acceptance for this item is that a dry run says exactly what a real
 * run would remove.
 *
 * Across orgs whatever context it is called from: the policy is the instance's,
 * and with Postgres row-level security a sweep inside one org's context would
 * reach only that org's rows, leaving suspended orgs' data past retention. The
 * raw guard is per org all the same (KENER-33).
 */
export function runRetention(policy: DataRetentionPolicy, nowTs: number, dryRun: boolean): Promise<RetentionRun> {
  return runAcrossOrgs(() => sweepAll(policy, nowTs, dryRun));
}

async function sweepAll(policy: DataRetentionPolicy, nowTs: number, dryRun: boolean): Promise<RetentionRun> {
  const { effective, clamped } = effectivePolicy(policy);
  const stages: RetentionStage[] = [];
  const knex = db.knexForPartitionMaintenance();

  const rawCutoff = nowTs - effective.retentionDays * DAY;

  // ---- stage 1: raw, each org only as far as its rollups ------------------
  const held = await rawHolds(knex, rawCutoff);
  for (const hold of held) {
    // **Loudly.** Silence here means an operator discovers a stalled rollup
    // worker by noticing missing history months later.
    const from = hold.deletedBefore === null ? "" : ` from ${new Date(hold.deletedBefore * 1000).toISOString()}`;
    console.warn(
      `Retention: KEEPING org ${hold.orgId}'s raw monitoring_data${from} because ${hold.reason}. Rollups must catch up first.`,
    );
  }
  const swept = await sweepRaw(knex, rawCutoff, held, dryRun);
  stages.push({ label: "raw", table: "monitoring_data", cutoff: rawCutoff, ...swept, skipped: null, held });

  // ---- stages 2-4: the rollup grains --------------------------------------
  const grainDays: Array<[RollupGrain, number]> = [
    ["5m", effective.rollup5mRetentionDays],
    ["15m", effective.rollup15mRetentionDays],
    ["1h", effective.rollup1hRetentionDays],
    ["1d", effective.rollup1dRetentionDays],
  ];
  for (const [grain, days] of grainDays) {
    const table = ROLLUP_TABLES[grain];
    if (days === 0) {
      stages.push({
        label: grain,
        table,
        cutoff: null,
        partitionsToDrop: [],
        rowsToDelete: 0,
        rowsDeleted: 0,
        skipped: "kept forever",
        held: [],
      });
      continue;
    }
    const cutoff = nowTs - days * DAY;
    const swept = await sweepTable(knex, table, "bucket_start", cutoff, dryRun);
    stages.push({ label: grain, table, cutoff, ...swept, skipped: null, held: [] });
  }

  return { dryRun, stages, effective, clamped };
}

/**
 * What the evidence does not show (J5).
 *
 * An auditor who finds a gap the document did not mention treats the whole
 * document as suspect, so this is built to say every one it can know about.
 * Everything here is pure: the inputs are numbers and lists the bundle already
 * gathered, which keeps the wording testable and keeps this file from reading
 * the database a second time and disagreeing with the first.
 */

export type GapReason =
  /** The rollup has a bucket for this hour and it holds no samples. */
  | "no-samples"
  /** The bucket exists and recorded that checks produced no data. */
  | "no-data-recorded"
  /** Nothing before the monitor's first bucket: not yet monitored, or retention removed it. */
  | "before-first-sample"
  /** Nothing after the monitor's last bucket. */
  | "after-last-sample";

export interface BucketPoint {
  start: number;
  total: number;
  noData: number;
}

export interface Gap {
  from: number;
  to: number;
  reason: GapReason;
}

/**
 * The stretches of `[from, to)` one monitor has no usable buckets for.
 *
 * `points` are that monitor's buckets in any order. Adjacent steps with the same
 * reason are merged, so a four-hour outage of the collector is one row, not four.
 */
export function findGaps(points: BucketPoint[], from: number, to: number, step: number): Gap[] {
  const byStart = new Map<number, BucketPoint>();
  for (const point of points) byStart.set(point.start, point);

  const gaps: Gap[] = [];
  const add = (start: number, end: number, reason: GapReason) => {
    if (end <= start) return;
    const last = gaps[gaps.length - 1];
    if (last && last.reason === reason && last.to === start) last.to = end;
    else gaps.push({ from: start, to: end, reason });
  };

  if (points.length === 0) {
    add(from, to, "no-samples");
    return gaps;
  }

  const starts = [...byStart.keys()].sort((a, b) => a - b);
  const first = starts[0];
  const last = starts[starts.length - 1];

  add(from, Math.min(first, to), "before-first-sample");

  for (let start = Math.max(first, from); start <= last && start < to; start += step) {
    const point = byStart.get(start);
    if (!point || point.total === 0) add(start, start + step, "no-samples");
    else if (point.noData > 0) add(start, start + step, "no-data-recorded");
  }

  add(Math.max(last + step, from), to, "after-last-sample");
  return gaps;
}

export interface Interval {
  from: number;
  to: number;
}

/** The total time covered by the intervals, clipped to the period, counting overlaps once. */
export function unionSeconds(intervals: Interval[], from: number, to: number): number {
  const clipped = intervals
    .map((interval) => ({ from: Math.max(interval.from, from), to: Math.min(interval.to, to) }))
    .filter((interval) => interval.to > interval.from)
    .sort((a, b) => a.from - b.from);

  let total = 0;
  let cursor = from;
  for (const interval of clipped) {
    const start = Math.max(interval.from, cursor);
    if (interval.to > start) {
      total += interval.to - start;
      cursor = interval.to;
    }
  }
  return total;
}

export type LimitationSeverity = "note" | "warning";

export interface Limitation {
  code: string;
  severity: LimitationSeverity;
  message: string;
}

export interface LimitationInput {
  range: { from: number; to: number; requestedTo: number; clamped: boolean };
  gaps: {
    /** Monitors with at least one gap other than the leading one. */
    monitorsWithGaps: number;
    /** Total seconds across monitors, leading gaps excluded. */
    gapSeconds: number;
    /** Monitors whose first sample is after the period began. */
    monitorsStartedLate: number;
    /** True when the per-monitor gap list was cut. */
    truncated: boolean;
  };
  maintenance: {
    occurrences: number;
    /** Wall-clock seconds in scope, overlaps counted once. */
    seconds: number;
    excludedFromAttainment: boolean;
    /** Samples left out of the figures because they fell inside a window. */
    excludedSamples: number;
  };
  incidents: {
    total: number;
    backfilledIds: number[];
    /** Opened by a person, so there is no detection time and MTTD is not measured. */
    reportedCount: number;
    /** The cap on incidents examined was hit. */
    truncated: boolean;
  };
  audit: {
    /** Null when the table holds nothing at all. */
    earliestTs: number | null;
    rows: number;
  };
  slo: { targets: number };
}

function day(ts: number): string {
  return new Date(ts * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function hours(seconds: number): string {
  const value = seconds / 3600;
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export function buildLimitations(input: LimitationInput): Limitation[] {
  const out: Limitation[] = [];

  if (input.range.clamped) {
    out.push({
      code: "range-clamped",
      severity: "warning",
      message: `The uptime figures end at ${day(input.range.to)}, not at the requested ${day(input.range.requestedTo)}: the rollups had not been sealed past that point.`,
    });
  }

  if (input.gaps.monitorsWithGaps > 0) {
    out.push({
      code: "monitoring-gaps",
      severity: "warning",
      message: `${input.gaps.monitorsWithGaps} monitor(s) have stretches with no usable samples, ${hours(input.gaps.gapSeconds)} hours in total. Those hours are not counted as up or down. They are listed in monitoring-gaps.csv${input.gaps.truncated ? " (the list was cut at its limit)" : ""}.`,
    });
  }

  if (input.gaps.monitorsStartedLate > 0) {
    out.push({
      code: "monitored-from",
      severity: "note",
      message: `${input.gaps.monitorsStartedLate} monitor(s) have no samples at the start of the period, because they were created later or older data was removed by retention. Their attainment covers only the time they were observed (see monitoring-gaps.csv, reason before-first-sample).`,
    });
  }

  if (input.maintenance.occurrences > 0) {
    out.push({
      code: "maintenance",
      severity: "note",
      message: input.maintenance.excludedFromAttainment
        ? `${input.maintenance.occurrences} maintenance occurrence(s) cover ${hours(input.maintenance.seconds)} hours of the period. ${input.maintenance.excludedSamples} sample(s) inside those windows are excluded from the attainment figures.`
        : `${input.maintenance.occurrences} maintenance occurrence(s) cover ${hours(input.maintenance.seconds)} hours of the period. They are NOT excluded from the attainment figures in this export.`,
    });
  }

  if (input.incidents.backfilledIds.length > 0) {
    out.push({
      code: "backfilled-incidents",
      severity: "warning",
      message: `${input.incidents.backfilledIds.length} incident(s) were entered after the fact and not observed by monitoring (ids ${input.incidents.backfilledIds.join(", ")}). They are marked source BACKFILL in incidents.csv.`,
    });
  }

  if (input.incidents.reportedCount > 0) {
    out.push({
      code: "reported-incidents",
      severity: "note",
      message: `${input.incidents.reportedCount} of ${input.incidents.total} incident(s) were declared by a person rather than detected by a monitor, so they have no detection time and are left out of the time-to-detect figure.`,
    });
  }

  if (input.incidents.truncated) {
    out.push({
      code: "incidents-truncated",
      severity: "warning",
      message:
        "More incidents started in this period than the export examines. The incident log and its figures are incomplete.",
    });
  }

  if (input.audit.earliestTs === null) {
    out.push({
      code: "audit-empty",
      severity: "warning",
      message: "The audit trail holds no rows at all, so no change in this period can be attributed to anyone.",
    });
  } else if (input.audit.earliestTs > input.range.from) {
    out.push({
      code: "audit-retention",
      severity: "warning",
      message: `The audit trail begins at ${day(input.audit.earliestTs)}. Changes before that were removed by retention or never recorded, so the first part of the period has no audit coverage.`,
    });
  }

  if (input.slo.targets > 0) {
    out.push({
      code: "slo-window",
      severity: "note",
      message:
        "SLO attainment is each target's stored evaluation over the target's own window, not a recalculation over this period.",
    });
  }

  out.push({
    code: "snapshot",
    severity: "note",
    message:
      "monitors.csv is the configuration at the time of export. Changes made during the period are in monitor-changes.csv and audit-trail.csv.",
  });

  return out;
}

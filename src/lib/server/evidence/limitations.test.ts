import { describe, expect, it } from "vitest";
import { buildLimitations, findGaps, unionSeconds, type LimitationInput } from "./limitations.js";

const H = 3600;
const point = (hour: number, total = 60, noData = 0) => ({ start: hour * H, total, noData });

describe("findGaps", () => {
  it("finds nothing in a complete run", () => {
    expect(findGaps([point(0), point(1), point(2)], 0, 3 * H, H)).toEqual([]);
  });

  it("reports a missing hour inside the run, and merges adjacent ones", () => {
    const gaps = findGaps([point(0), point(3), point(4)], 0, 5 * H, H);
    expect(gaps).toEqual([{ from: 1 * H, to: 3 * H, reason: "no-samples" }]);
  });

  it("treats an empty bucket as a gap and a bucket with no-data rows as its own reason", () => {
    const gaps = findGaps([point(0), point(1, 0), point(2, 60, 5), point(3)], 0, 4 * H, H);
    expect(gaps).toEqual([
      { from: 1 * H, to: 2 * H, reason: "no-samples" },
      { from: 2 * H, to: 3 * H, reason: "no-data-recorded" },
    ]);
  });

  it("names the stretch before the first sample and after the last", () => {
    const gaps = findGaps([point(2), point(3)], 0, 6 * H, H);
    expect(gaps).toEqual([
      { from: 0, to: 2 * H, reason: "before-first-sample" },
      { from: 4 * H, to: 6 * H, reason: "after-last-sample" },
    ]);
  });

  it("calls a monitor with no buckets dark for the whole period", () => {
    expect(findGaps([], 0, 3 * H, H)).toEqual([{ from: 0, to: 3 * H, reason: "no-samples" }]);
  });

  it("does not depend on the order the buckets arrive in", () => {
    expect(findGaps([point(3), point(0)], 0, 4 * H, H)).toEqual(findGaps([point(0), point(3)], 0, 4 * H, H));
  });
});

describe("unionSeconds", () => {
  it("counts overlapping windows once and clips to the period", () => {
    const total = unionSeconds(
      [
        { from: -100, to: 100 },
        { from: 50, to: 200 },
        { from: 900, to: 5000 },
      ],
      0,
      1000,
    );
    expect(total).toBe(200 + 100);
  });

  it("is zero with no windows", () => {
    expect(unionSeconds([], 0, 1000)).toBe(0);
  });
});

function input(overrides: Partial<LimitationInput> = {}): LimitationInput {
  return {
    range: { from: 1_000_000, to: 2_000_000, requestedTo: 2_000_000, clamped: false },
    gaps: { monitorsWithGaps: 0, gapSeconds: 0, monitorsStartedLate: 0, truncated: false },
    maintenance: { occurrences: 0, seconds: 0, excludedFromAttainment: true, excludedSamples: 0 },
    incidents: { total: 0, backfilledIds: [], reportedCount: 0, truncated: false },
    audit: { earliestTs: 500_000, rows: 10 },
    slo: { targets: 0 },
    ...overrides,
  };
}

const codes = (l: ReturnType<typeof buildLimitations>) => l.map((x) => x.code);

describe("buildLimitations", () => {
  it("says only the snapshot note when nothing is wrong", () => {
    expect(codes(buildLimitations(input()))).toEqual(["snapshot"]);
  });

  it("warns about a clamped range with both dates", () => {
    const out = buildLimitations(input({ range: { from: 0, to: 86400, requestedTo: 172800, clamped: true } }));
    const message = out.find((l) => l.code === "range-clamped")!.message;
    expect(message).toContain("1970-01-02");
    expect(message).toContain("1970-01-03");
  });

  it("names backfilled incidents by id", () => {
    const out = buildLimitations(
      input({ incidents: { total: 4, backfilledIds: [7, 9], reportedCount: 0, truncated: false } }),
    );
    const entry = out.find((l) => l.code === "backfilled-incidents")!;
    expect(entry.severity).toBe("warning");
    expect(entry.message).toContain("ids 7, 9");
  });

  it("warns when the audit trail starts after the period does, and when it is empty", () => {
    expect(codes(buildLimitations(input({ audit: { earliestTs: 1_500_000, rows: 3 } })))).toContain("audit-retention");
    expect(codes(buildLimitations(input({ audit: { earliestTs: null, rows: 0 } })))).toContain("audit-empty");
    expect(codes(buildLimitations(input({ audit: { earliestTs: 1_000_000, rows: 3 } })))).not.toContain(
      "audit-retention",
    );
  });

  it("says plainly when maintenance was not excluded", () => {
    const out = buildLimitations(
      input({ maintenance: { occurrences: 2, seconds: 7200, excludedFromAttainment: false, excludedSamples: 0 } }),
    );
    expect(out.find((l) => l.code === "maintenance")!.message).toContain("NOT excluded");
  });

  it("reports excluded maintenance with hours and sample count", () => {
    const out = buildLimitations(
      input({ maintenance: { occurrences: 2, seconds: 5400, excludedFromAttainment: true, excludedSamples: 90 } }),
    );
    const message = out.find((l) => l.code === "maintenance")!.message;
    expect(message).toContain("1.5 hours");
    expect(message).toContain("90 sample(s)");
  });

  it("flags gaps, late starts, reported incidents and truncation", () => {
    const out = buildLimitations(
      input({
        gaps: { monitorsWithGaps: 2, gapSeconds: 10800, monitorsStartedLate: 1, truncated: true },
        incidents: { total: 5, backfilledIds: [], reportedCount: 3, truncated: true },
        slo: { targets: 1 },
      }),
    );
    expect(codes(out)).toEqual(
      expect.arrayContaining([
        "monitoring-gaps",
        "monitored-from",
        "reported-incidents",
        "incidents-truncated",
        "slo-window",
      ]),
    );
    expect(out.find((l) => l.code === "monitoring-gaps")!.message).toContain("3 hours");
    expect(out.find((l) => l.code === "monitoring-gaps")!.message).toContain("cut at its limit");
  });

  it("uses no em dash", () => {
    const out = buildLimitations(
      input({
        range: { from: 0, to: 1, requestedTo: 2, clamped: true },
        gaps: { monitorsWithGaps: 1, gapSeconds: 3600, monitorsStartedLate: 1, truncated: false },
        incidents: { total: 1, backfilledIds: [1], reportedCount: 1, truncated: true },
        slo: { targets: 1 },
        audit: { earliestTs: null, rows: 0 },
        maintenance: { occurrences: 1, seconds: 3600, excludedFromAttainment: true, excludedSamples: 1 },
      }),
    );
    for (const l of out) expect(l.message).not.toContain("—");
  });
});

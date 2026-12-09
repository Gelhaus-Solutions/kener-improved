import { beforeEach, describe, expect, it, vi } from "vitest";
import { getOrgContext, runWithOrg } from "../db/orgContext";

// KENER-33: the retention policy is the instance's, so the sweep reaches every
// org's rows and always runs across orgs. The raw guard is per org, and a
// partition, which holds every org's rows, is dropped only before every held
// org's watermark. The deletes themselves are covered on Postgres in
// rowLevelSecurity.pg.test.ts.

const DAY = 86400;
const NOW = 10_000_000_000;
const CUTOFF = NOW - 90 * DAY;

const state = vi.hoisted(() => ({
  contexts: [] as unknown[],
  orgs: [] as number[],
  /** Per org: the watermark of every grain, or null for an unfinished backfill. */
  watermarks: new Map<number, number | null>(),
  partitioned: false,
  partitionBounds: [] as number[],
}));

/** A query builder that answers what the sweep asks and records the org filter. */
function fakeQuery(table: string) {
  let orgId: number | null = null;
  const query: Record<string, unknown> = {};
  const chain = (...args: unknown[]) => {
    if (typeof args[0] === "function") (args[0] as (q: unknown) => void)(query);
    if (args[0] === "org_id" && typeof args[1] === "number") orgId = args[1];
    return query;
  };
  for (const name of ["where", "andWhere", "whereNotIn", "orWhereNull", "min", "count"]) query[name] = chain;
  query.first = async (column?: string) => {
    state.contexts.push(getOrgContext());
    // The existence check for a held org: every org here has samples.
    if (table === "monitoring_data" && column === "timestamp") return orgId === null ? undefined : { timestamp: 1 };
    return { c: 0, lo: null };
  };
  return query;
}

vi.mock("../db/db.js", () => ({
  default: {
    getAllOrgs: async () => state.orgs.map((id) => ({ id })),
    getRollupRegionIds: async () => [0],
    getRollupState: async (grain: string, region_id: number) => {
      const watermark = state.watermarks.get(getOrgContext()!.orgId!);
      return watermark === null
        ? { grain, region_id, backfill_complete: false, watermark_ts: null }
        : { grain, region_id, backfill_complete: true, watermark_ts: watermark };
    },
    knexForPartitionMaintenance: () => fakeQuery,
  },
}));
vi.mock("../db/partitions.js", () => ({
  isPartitioned: async () => state.partitioned,
  partitionsEntirelyBefore: async (_knex: unknown, _table: string, before: number) => {
    state.partitionBounds.push(before);
    return [];
  },
  dropPartition: async () => {},
}));
vi.mock("./rollupEngine.js", () => ({ ROLLUP_LAG_SECONDS: 3600 }));

const { runRetention } = await import("./retention");

const policy = {
  enabled: true,
  retentionDays: 90,
  rollup5mRetentionDays: 400,
  rollup15mRetentionDays: 400,
  rollup1hRetentionDays: 1095,
  rollup1dRetentionDays: 0,
};

describe("runRetention", () => {
  beforeEach(() => {
    state.contexts = [];
    state.orgs = [];
    state.watermarks = new Map();
    state.partitioned = false;
    state.partitionBounds = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("sweeps across orgs when called inside one org's context", async () => {
    const run = await runWithOrg(2, () => runRetention(policy, NOW, true));
    // raw, 5m, 15m and 1h are counted; 1d is kept forever.
    expect(run.stages).toHaveLength(5);
    expect(state.contexts).toHaveLength(4);
    for (const context of state.contexts) expect(context).toEqual({ orgId: null, system: true });
  });

  it("drops raw partitions only before the furthest-behind org's watermark", async () => {
    state.partitioned = true;
    state.orgs = [1, 2, 3];
    state.watermarks.set(1, NOW - DAY);
    state.watermarks.set(2, CUTOFF - 5 * DAY);
    state.watermarks.set(3, CUTOFF - 2 * DAY);
    const run = await runRetention(policy, NOW, true);
    expect(run.stages[0].held.map((hold) => [hold.orgId, hold.deletedBefore])).toEqual([
      [2, CUTOFF - 5 * DAY],
      [3, CUTOFF - 2 * DAY],
    ]);
    // raw first, then 5m, 15m and 1h at their own cutoffs.
    expect(state.partitionBounds[0]).toBe(CUTOFF - 5 * DAY);
    expect(state.partitionBounds).toHaveLength(4);
  });

  it("drops no raw partition while an org's backfill is unfinished", async () => {
    state.partitioned = true;
    state.orgs = [1, 2];
    state.watermarks.set(1, NOW - DAY);
    state.watermarks.set(2, null);
    const run = await runRetention(policy, NOW, true);
    expect(run.stages[0].held).toEqual([
      { orgId: 2, deletedBefore: null, reason: "the 5m rollup backfill has not finished" },
    ]);
    expect(state.partitionBounds).toHaveLength(3);
    expect(state.partitionBounds).not.toContain(CUTOFF);
  });
});

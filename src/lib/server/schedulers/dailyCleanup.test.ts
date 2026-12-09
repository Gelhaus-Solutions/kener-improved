import { beforeEach, describe, expect, it, vi } from "vitest";
import { getOrgContext, runAcrossOrgs } from "../db/orgContext";

// The daily job's retention (KENER-33). `dataRetentionPolicy` and
// `auditRetentionDays` are the instance's, and active orgs are not every org, so
// both sweeps run once, across orgs, whatever the org list holds.

const state = vi.hoisted(() => ({
  processor: null as null | ((job: unknown) => Promise<unknown>),
  activeOrgs: [] as number[],
  pruneContexts: [] as Array<{ orgId: number | null; system: boolean } | undefined>,
  retentionContexts: [] as Array<{ orgId: number | null; system: boolean } | undefined>,
  retentionEnabled: false,
}));

vi.mock("../queues/q.js", () => ({
  default: {
    createQueue: () => ({ upsertJobScheduler: async () => {} }),
    createWorker: (_queue: unknown, processor: (job: unknown) => Promise<unknown>) => {
      state.processor = processor;
      return { on: () => {}, close: async () => {} };
    },
  },
}));
vi.mock("../db/db.js", () => ({
  default: {
    getActiveOrgIds: async () => state.activeOrgs,
    getSiteDataByKey: async () => ({ value: JSON.stringify({ enabled: state.retentionEnabled }) }),
    pruneAuditLog: async () => {
      state.pruneContexts.push(getOrgContext());
      return 3;
    },
    pruneSessions: async () => 0,
    knexForPartitionMaintenance: () => null,
  },
}));
vi.mock("../controllers/siteDataController.js", () => ({ GetSiteDataByKey: async () => "30" }));
vi.mock("../db/partitions.js", () => ({ ensurePartitions: async () => [] }));
vi.mock("../services/retention.js", () => ({
  runRetention: async () => {
    state.retentionContexts.push(getOrgContext());
    return { clamped: [], stages: [{ rowsDeleted: 4, skipped: null, partitionsToDrop: [], held: [] }], effective: {} };
  },
}));

const { start } = await import("./dailyCleanup");
await start();

// As the queue runs a job with no org in its payload.
const runJob = () => runAcrossOrgs(() => state.processor!({}) as Promise<{ prunedAuditRows: number }>);

describe("the daily cleanup's instance-wide sweeps", () => {
  beforeEach(() => {
    state.pruneContexts = [];
    state.retentionContexts = [];
    state.retentionEnabled = false;
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("runs once across orgs, not once per org", async () => {
    state.activeOrgs = [1, 2, 3];
    const result = await runJob();
    expect(state.pruneContexts).toEqual([{ orgId: null, system: true }]);
    expect(result.prunedAuditRows).toBe(3);
  });

  it("runs when no org is active, so a suspended org's rows still age out", async () => {
    state.activeOrgs = [];
    await runJob();
    expect(state.pruneContexts).toHaveLength(1);
  });

  it("sweeps monitoring data once across orgs, so a suspended org's rows still age out", async () => {
    state.retentionEnabled = true;
    state.activeOrgs = [1];
    const result = (await runJob()) as unknown as { deletedRows: number; skipped: boolean };
    expect(state.retentionContexts).toEqual([{ orgId: null, system: true }]);
    expect(result.deletedRows).toBe(4);
    expect(result.skipped).toBe(false);
  });
});

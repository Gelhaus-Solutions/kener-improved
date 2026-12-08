import { beforeEach, describe, expect, it, vi } from "vitest";
import { getOrgContext, runAcrossOrgs } from "../db/orgContext";

// The daily job's audit retention (KENER-33). `auditRetentionDays` is the
// instance's, and the per-org loop covers active orgs only, so the audit prune
// runs once, across orgs, whatever the org list holds.

const state = vi.hoisted(() => ({
  processor: null as null | ((job: unknown) => Promise<unknown>),
  activeOrgs: [] as number[],
  pruneContexts: [] as Array<{ orgId: number | null; system: boolean } | undefined>,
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
    getSiteDataByKey: async () => ({ value: JSON.stringify({ enabled: false }) }),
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
vi.mock("../services/retention.js", () => ({ runRetention: async () => ({ clamped: [], stages: [] }) }));

const { start } = await import("./dailyCleanup");
await start();

// As the queue runs a job with no org in its payload.
const runJob = () => runAcrossOrgs(() => state.processor!({}) as Promise<{ prunedAuditRows: number }>);

describe("the daily cleanup's audit prune", () => {
  beforeEach(() => {
    state.pruneContexts = [];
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
});

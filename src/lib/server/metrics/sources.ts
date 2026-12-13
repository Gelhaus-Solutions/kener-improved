import db from "../db/db.js";
import { runAcrossOrgs } from "../db/orgContext.js";
import { redisConnection } from "../redisConnector.js";
import { registeredQueues } from "../queues/q.js";
import { GetNowTimestampUTC } from "../tool.js";
import { SAMPLE_WINDOW_SECONDS, type MetricsSources } from "./collect.js";

const QUEUE_STATES = ["waiting", "active", "delayed", "failed", "prioritized"] as const;
// The delivery counts group the largest table, so a scrape every few seconds reads them at most once a minute
const DELIVERY_TTL_SECONDS = 60;

let deliveryMemo: { at: number; rows: Awaited<ReturnType<MetricsSources["deliveries"]>> } | null = null;

// Commands sent while disconnected queue forever on the shared client, so nothing is asked of a Redis that is not ready
function requireRedis(): void {
  if (redisConnection().status !== "ready") throw new Error("redis is not ready");
}

// Instance-wide reads, on the worker pool so a scrape never takes a connection from a page view
const acrossOrgs = <T>(read: () => Promise<T>): Promise<T> => db.runInWorkerContext(() => runAcrossOrgs(read));

export const defaultMetricsSources: MetricsSources = {
  now: () => GetNowTimestampUTC(),

  async dependencies() {
    const database = await db.ping();
    let redis = false;
    try {
      requireRedis();
      redis = (await redisConnection().ping()) === "PONG";
    } catch {
      redis = false;
    }
    return { database, redis };
  },

  async queues() {
    requireRedis();
    return await Promise.all(
      registeredQueues().map(async (queue) => {
        const counts = await queue.getJobCounts(...QUEUE_STATES);
        const [oldest] = await queue.getJobs(["wait"], 0, 0, true);
        return {
          queue: queue.name,
          counts,
          oldestWaitingAt: oldest?.timestamp ? Math.floor(oldest.timestamp / 1000) : null,
        };
      }),
    );
  },

  monitors: () =>
    acrossOrgs(async () => {
      const monitors = await db.getMonitors({ status: "ACTIVE" });
      const latest = await db.getLatestMonitoringDataAllActive(monitors.map((m) => m.tag));
      const newest = new Map(latest.map((row) => [row.monitor_tag, Number(row.timestamp)]));
      return monitors.map((m) => ({
        org_id: Number((m as { org_id?: number }).org_id ?? 0),
        monitor_tag: m.tag,
        last_sample_at: newest.get(m.tag) ?? null,
      }));
    }),

  samples: () => acrossOrgs(() => db.getRecentSampleStats(GetNowTimestampUTC() - SAMPLE_WINDOW_SECONDS)),

  probeAgents: () =>
    acrossOrgs(async () =>
      (await db.getProbeAgents()).map((agent) => ({
        org_id: agent.org_id,
        name: agent.name,
        region_id: agent.region_id,
        status: agent.status,
        last_seen_at: agent.last_seen_at,
      })),
    ),

  async deliveries() {
    const now = GetNowTimestampUTC();
    if (deliveryMemo && now - deliveryMemo.at < DELIVERY_TTL_SECONDS) return deliveryMemo.rows;
    const rows = await acrossOrgs(async () => {
      const out: Awaited<ReturnType<MetricsSources["deliveries"]>> = [];
      for (const orgId of await db.getActiveOrgIds()) {
        const byConsumer = await db.getDeliveryCountsByConsumer(orgId);
        for (const [consumer, statuses] of Object.entries(byConsumer)) {
          for (const [status, count] of Object.entries(statuses)) out.push({ org_id: orgId, consumer, status, count });
        }
      }
      return out;
    });
    deliveryMemo = { at: now, rows };
    return rows;
  },

  rollups: () =>
    acrossOrgs(async () => {
      const [states, dirtyHours] = await Promise.all([db.getAllRollupStates(), db.countDirtyHours()]);
      return {
        states: states.map((s) => ({
          org_id: s.org_id,
          grain: s.grain,
          region_id: s.region_id,
          watermark_ts: s.watermark_ts,
        })),
        dirtyHours,
      };
    }),

  pools: () => db.poolStats(),
};

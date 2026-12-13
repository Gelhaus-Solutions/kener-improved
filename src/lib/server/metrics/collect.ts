import type { Metric } from "./prometheus.js";
import type { RecentSampleStat } from "../db/repositories/monitoring.js";

/** How far back the per-monitor sample counts and latencies reach. */
export const SAMPLE_WINDOW_SECONDS = 900;
const WINDOW = `${SAMPLE_WINDOW_SECONDS / 60} minutes`;

/** I2o. What the instance reads to describe itself. Each source may fail alone; the scrape still answers. */
export interface MetricsSources {
  /** UTC seconds. */
  now(): number;
  dependencies(): Promise<{ database: boolean; redis: boolean }>;
  queues(): Promise<Array<{ queue: string; counts: Record<string, number>; oldestWaitingAt: number | null }>>;
  monitors(): Promise<Array<{ org_id: number; monitor_tag: string; last_sample_at: number | null }>>;
  /** Merged-region samples of the last SAMPLE_WINDOW_SECONDS, per monitor and status. */
  samples(): Promise<RecentSampleStat[]>;
  probeAgents(): Promise<
    Array<{ org_id: number; name: string; region_id: number; status: string; last_seen_at: number | null }>
  >;
  deliveries(): Promise<Array<{ org_id: number; consumer: string; status: string; count: number }>>;
  rollups(): Promise<{
    states: Array<{ org_id: number; grain: string; region_id: number; watermark_ts: number | null }>;
    dirtyHours: number;
  }>;
  pools(): Array<{ pool: string; used: number; free: number; pending: number; max: number }>;
}

const SOURCE_TIMEOUT_MS = 5000;

async function settle<T>(read: () => Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("metrics source timed out")), SOURCE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

const gauge = (name: string, help: string, samples: Metric["samples"]): Metric => ({
  name,
  help,
  type: "gauge",
  samples,
});

// An age is null when the thing never happened; such a series is left out rather than reported as zero
const age = (now: number, at: number | null | undefined): number | null =>
  at === null || at === undefined ? null : Math.max(0, now - Number(at));

export async function collectMetrics(sources: MetricsSources): Promise<Metric[]> {
  const now = sources.now();
  const [dependencies, queues, monitors, samples, probeAgents, deliveries, rollups] = await Promise.all([
    settle(() => sources.dependencies()),
    settle(() => sources.queues()),
    settle(() => sources.monitors()),
    settle(() => sources.samples()),
    settle(() => sources.probeAgents()),
    settle(() => sources.deliveries()),
    settle(() => sources.rollups()),
  ]);
  let pools: ReturnType<MetricsSources["pools"]> | undefined;
  try {
    pools = sources.pools();
  } catch {
    pools = undefined;
  }

  const read = { dependencies, queues, monitors, samples, probe_agents: probeAgents, deliveries, rollups, pools };
  const metrics: Metric[] = [
    gauge(
      "kener_metrics_source_up",
      "1 when this scrape could read the source, 0 when it failed or timed out.",
      Object.entries(read).map(([source, value]) => ({ labels: { source }, value: value === undefined ? 0 : 1 })),
    ),
  ];

  if (dependencies) {
    metrics.push(
      gauge("kener_dependency_up", "1 when the dependency answers.", [
        { labels: { dependency: "database" }, value: dependencies.database ? 1 : 0 },
        { labels: { dependency: "redis" }, value: dependencies.redis ? 1 : 0 },
      ]),
    );
  }

  if (queues) {
    metrics.push(
      gauge(
        "kener_queue_jobs",
        "Jobs in each BullMQ queue by state.",
        queues.flatMap(({ queue, counts }) =>
          Object.entries(counts).map(([state, value]) => ({ labels: { queue, state }, value })),
        ),
      ),
      gauge(
        "kener_queue_oldest_waiting_age_seconds",
        "Age of the oldest job still waiting in each queue; absent when none waits.",
        queues.flatMap(({ queue, oldestWaitingAt }) => {
          const seconds = age(now, oldestWaitingAt);
          return seconds === null ? [] : [{ labels: { queue }, value: seconds }];
        }),
      ),
    );
  }

  if (monitors) {
    metrics.push(
      gauge(
        "kener_monitor_last_sample_age_seconds",
        "Seconds since the newest sample of each active monitor; absent for one that never reported.",
        monitors.flatMap(({ org_id, monitor_tag, last_sample_at }) => {
          const seconds = age(now, last_sample_at);
          return seconds === null ? [] : [{ labels: { org_id, monitor_tag }, value: seconds }];
        }),
      ),
      gauge("kener_monitors_without_samples", "Active monitors that have never reported a sample.", [
        { value: monitors.filter((m) => m.last_sample_at === null).length },
      ]),
    );
  }

  if (samples) {
    const latency = new Map<
      string,
      { org_id: number; monitor_tag: string; timed: number; sum: number; max: number | null }
    >();
    for (const row of samples) {
      const key = `${row.org_id}\u0000${row.monitor_tag}`;
      const entry = latency.get(key) ?? {
        org_id: row.org_id,
        monitor_tag: row.monitor_tag,
        timed: 0,
        sum: 0,
        max: null,
      };
      entry.timed += row.timed;
      entry.sum += row.latency_sum;
      if (row.latency_max !== null) entry.max = Math.max(entry.max ?? row.latency_max, row.latency_max);
      latency.set(key, entry);
    }
    const timed = [...latency.values()].filter((entry) => entry.timed > 0);
    metrics.push(
      gauge(
        "kener_monitor_samples",
        `Samples of each monitor in the last ${WINDOW}, by status, as the status page counts them.`,
        samples.map(({ org_id, monitor_tag, status, samples: value }) => ({
          labels: { org_id, monitor_tag, status },
          value,
        })),
      ),
      gauge(
        "kener_monitor_latency_avg_ms",
        `Mean latency of each monitor's samples in the last ${WINDOW}; absent when none carried one.`,
        timed.map(({ org_id, monitor_tag, sum, timed: count }) => ({
          labels: { org_id, monitor_tag },
          value: sum / count,
        })),
      ),
      gauge(
        "kener_monitor_latency_max_ms",
        `Highest latency of each monitor's samples in the last ${WINDOW}; absent when none carried one.`,
        timed.map(({ org_id, monitor_tag, max }) => ({ labels: { org_id, monitor_tag }, value: max ?? 0 })),
      ),
    );
  }

  if (probeAgents) {
    metrics.push(
      gauge(
        "kener_probe_agent_last_seen_age_seconds",
        "Seconds since each remote probe agent last reported; absent for one never seen.",
        probeAgents.flatMap(({ org_id, name, region_id, status, last_seen_at }) => {
          const seconds = age(now, last_seen_at);
          return seconds === null ? [] : [{ labels: { org_id, agent: name, region_id, status }, value: seconds }];
        }),
      ),
    );
  }

  if (deliveries) {
    metrics.push(
      gauge(
        "kener_event_deliveries",
        "Event bus deliveries by consumer and status.",
        deliveries.map(({ org_id, consumer, status, count }) => ({
          labels: { org_id, consumer, status },
          value: count,
        })),
      ),
    );
  }

  if (rollups) {
    metrics.push(
      gauge(
        "kener_rollup_watermark_lag_seconds",
        "Seconds the rollups of each grain and region trail now; absent before the first rollup.",
        rollups.states.flatMap(({ org_id, grain, region_id, watermark_ts }) => {
          const seconds = age(now, watermark_ts);
          return seconds === null ? [] : [{ labels: { org_id, grain, region_id }, value: seconds }];
        }),
      ),
      gauge("kener_rollup_dirty_hours", "Hours of samples waiting to be rolled up again.", [
        { value: rollups.dirtyHours },
      ]),
    );
  }

  if (pools) {
    metrics.push(
      gauge(
        "kener_db_pool_connections",
        "Database pool connections by state, and the pool's maximum.",
        pools.flatMap(({ pool, used, free, pending, max }) => [
          { labels: { pool, state: "used" }, value: used },
          { labels: { pool, state: "free" }, value: free },
          { labels: { pool, state: "pending" }, value: pending },
          { labels: { pool, state: "max" }, value: max },
        ]),
      ),
    );
  }

  return metrics;
}

import type { Metric } from "./prometheus.js";

/** I2o. What the instance reads to describe itself. Each source may fail alone; the scrape still answers. */
export interface MetricsSources {
  /** UTC seconds. */
  now(): number;
  dependencies(): Promise<{ database: boolean; redis: boolean }>;
  queues(): Promise<Array<{ queue: string; counts: Record<string, number>; oldestWaitingAt: number | null }>>;
  monitors(): Promise<Array<{ org_id: number; monitor_tag: string; last_sample_at: number | null }>>;
  probeAgents(): Promise<
    Array<{
      org_id: number;
      name: string;
      region_id: number;
      transport: string;
      status: string;
      last_seen_at: number | null;
    }>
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
  const [dependencies, queues, monitors, probeAgents, deliveries, rollups] = await Promise.all([
    settle(() => sources.dependencies()),
    settle(() => sources.queues()),
    settle(() => sources.monitors()),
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

  const read = { dependencies, queues, monitors, probe_agents: probeAgents, deliveries, rollups, pools };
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

  if (probeAgents) {
    metrics.push(
      gauge(
        "kener_probe_agent_last_seen_age_seconds",
        "Seconds since each remote probe agent last reported; absent for one never seen. A FLEET one reports only when it is given a check.",
        probeAgents.flatMap(({ org_id, name, region_id, transport, status, last_seen_at }) => {
          const seconds = age(now, last_seen_at);
          return seconds === null
            ? []
            : [{ labels: { org_id, agent: name, region_id, transport, status }, value: seconds }];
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

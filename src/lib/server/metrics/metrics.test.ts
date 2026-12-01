import { describe, expect, it } from "vitest";
import { metricsAccess, renderPrometheus, PROMETHEUS_CONTENT_TYPE } from "./prometheus.js";
import { collectMetrics, type MetricsSources } from "./collect.js";
import { MetricsResponse } from "./endpoint.js";
import DbImpl from "../db/dbimpl.js";

const NOW = 1_800_000_000;

function sources(overrides: Partial<MetricsSources> = {}): MetricsSources {
  return {
    now: () => NOW,
    dependencies: async () => ({ database: true, redis: false }),
    queues: async () => [
      { queue: "monitorExecuteQueue", counts: { waiting: 3, active: 1 }, oldestWaitingAt: NOW - 90 },
      { queue: "emailQueue", counts: { waiting: 0, active: 0 }, oldestWaitingAt: null },
    ],
    monitors: async () => [
      { org_id: 1, monitor_tag: "api", last_sample_at: NOW - 60 },
      { org_id: 1, monitor_tag: "new", last_sample_at: null },
    ],
    samples: async () => [
      { org_id: 1, monitor_tag: "api", status: "DOWN", samples: 3, timed: 1, latency_sum: 900, latency_max: 900 },
      { org_id: 1, monitor_tag: "api", status: "UP", samples: 12, timed: 12, latency_sum: 1200, latency_max: 180 },
      { org_id: 1, monitor_tag: "push", status: "UP", samples: 15, timed: 0, latency_sum: 0, latency_max: null },
    ],
    probeAgents: async () => [
      { org_id: 1, name: "fra-1", region_id: 2, status: "ACTIVE", last_seen_at: NOW - 400 },
      { org_id: 1, name: "never", region_id: 3, status: "ACTIVE", last_seen_at: null },
    ],
    deliveries: async () => [{ org_id: 1, consumer: "webhooks", status: "DEAD", count: 4 }],
    rollups: async () => ({
      states: [
        { org_id: 1, grain: "hour", region_id: 0, watermark_ts: NOW - 7200 },
        { org_id: 1, grain: "day", region_id: 0, watermark_ts: null },
      ],
      dirtyHours: 5,
    }),
    pools: () => [{ pool: "web", used: 2, free: 8, pending: 0, max: 10 }],
    ...overrides,
  };
}

const lineOf = (text: string, prefix: string) => text.split("\n").find((line) => line.startsWith(prefix));

describe("renderPrometheus", () => {
  it("writes HELP and TYPE, then one line per sample with escaped labels", () => {
    const text = renderPrometheus([
      {
        name: "kener_x",
        help: "A help\nline",
        type: "gauge",
        samples: [{ labels: { tag: 'a"b\\c\nd' }, value: 1 }, { value: NaN }, { value: Infinity }],
      },
    ]);

    expect(text).toBe(
      [
        "# HELP kener_x A help\\nline",
        "# TYPE kener_x gauge",
        'kener_x{tag="a\\"b\\\\c\\nd"} 1',
        "kener_x NaN",
        "kener_x +Inf",
        "",
      ].join("\n"),
    );
  });
});

describe("metricsAccess", () => {
  it.each([
    [undefined, undefined, "disabled"],
    ["Bearer anything", "", "disabled"],
    [undefined, "s3cret-token", "denied"],
    ["Basic s3cret-token", "s3cret-token", "denied"],
    ["Bearer wrong", "s3cret-token", "denied"],
    ["Bearer s3cret-token", "s3cret-token", "ok"],
    ["bearer  s3cret-token ", "s3cret-token", "ok"],
  ])("answers %j against %j with %s", (header, token, expected) => {
    expect(metricsAccess(header, token)).toBe(expected);
  });

  it("denies a header of a scheme and endless blanks without stalling", () => {
    const started = performance.now();
    expect(metricsAccess(`Bearer ${" ".repeat(100_000)}\n`, "s3cret-token")).toBe("denied");
    expect(performance.now() - started).toBeLessThan(100);
  });
});

describe("collectMetrics", () => {
  it("turns timestamps into ages and leaves out what never happened", async () => {
    const text = renderPrometheus(await collectMetrics(sources()));

    expect(lineOf(text, 'kener_monitor_last_sample_age_seconds{org_id="1",monitor_tag="api"}')).toMatch(/ 60$/);
    expect(text).not.toContain('monitor_tag="new"');
    expect(lineOf(text, "kener_monitors_without_samples ")).toBe("kener_monitors_without_samples 1");
    expect(lineOf(text, 'kener_probe_agent_last_seen_age_seconds{org_id="1",agent="fra-1"')).toMatch(/ 400$/);
    expect(text).not.toContain('agent="never"');
    expect(lineOf(text, 'kener_queue_oldest_waiting_age_seconds{queue="monitorExecuteQueue"}')).toMatch(/ 90$/);
    expect(text).not.toContain('kener_queue_oldest_waiting_age_seconds{queue="emailQueue"}');
    expect(lineOf(text, 'kener_queue_jobs{queue="monitorExecuteQueue",state="waiting"}')).toMatch(/ 3$/);
    expect(lineOf(text, 'kener_rollup_watermark_lag_seconds{org_id="1",grain="hour",region_id="0"}')).toMatch(/ 7200$/);
    expect(lineOf(text, 'kener_dependency_up{dependency="redis"}')).toMatch(/ 0$/);
    expect(lineOf(text, 'kener_event_deliveries{org_id="1",consumer="webhooks",status="DEAD"}')).toMatch(/ 4$/);
    expect(lineOf(text, 'kener_db_pool_connections{pool="web",state="used"}')).toMatch(/ 2$/);
  });

  it("counts each monitor's recent samples by status, and its latency over the samples that carried one", async () => {
    const text = renderPrometheus(await collectMetrics(sources()));

    expect(lineOf(text, 'kener_monitor_samples{org_id="1",monitor_tag="api",status="DOWN"}')).toMatch(/ 3$/);
    expect(lineOf(text, 'kener_monitor_samples{org_id="1",monitor_tag="api",status="UP"}')).toMatch(/ 12$/);
    expect(lineOf(text, 'kener_monitor_latency_avg_ms{org_id="1",monitor_tag="api"}')).toMatch(/ 161\.53846/);
    expect(lineOf(text, 'kener_monitor_latency_max_ms{org_id="1",monitor_tag="api"}')).toMatch(/ 900$/);
    expect(lineOf(text, 'kener_monitor_samples{org_id="1",monitor_tag="push",status="UP"}')).toMatch(/ 15$/);
    expect(text).not.toContain('kener_monitor_latency_avg_ms{org_id="1",monitor_tag="push"}');
    expect(text).toContain("# HELP kener_monitor_samples Samples of each monitor in the last 15 minutes");
  });

  it("reports a failing source as down and still answers with the others", async () => {
    const text = renderPrometheus(
      await collectMetrics(
        sources({
          queues: async () => {
            throw new Error("redis is not ready");
          },
          pools: () => {
            throw new Error("no pool");
          },
        }),
      ),
    );

    expect(lineOf(text, 'kener_metrics_source_up{source="queues"}')).toMatch(/ 0$/);
    expect(lineOf(text, 'kener_metrics_source_up{source="pools"}')).toMatch(/ 0$/);
    expect(lineOf(text, 'kener_metrics_source_up{source="monitors"}')).toMatch(/ 1$/);
    expect(text).not.toContain("kener_queue_jobs");
    expect(text).toContain("kener_monitor_last_sample_age_seconds");
  });
});

describe("MetricsResponse", () => {
  it("has no endpoint while KENER_METRICS_TOKEN is unset", async () => {
    expect(await MetricsResponse("Bearer x", sources(), undefined)).toMatchObject({ status: 404 });
  });

  it("refuses a wrong token and names the scheme", async () => {
    const answer = await MetricsResponse("Bearer wrong", sources(), "s3cret-token");
    expect(answer).toMatchObject({ status: 401, headers: { "WWW-Authenticate": 'Bearer realm="kener-metrics"' } });
    expect(answer.body).not.toContain("kener_");
  });

  it("answers the Prometheus text format to the right token", async () => {
    const answer = await MetricsResponse("Bearer s3cret-token", sources(), "s3cret-token");
    expect(answer).toMatchObject({ status: 200, contentType: PROMETHEUS_CONTENT_TYPE });
    expect(answer.body).toContain("# TYPE kener_queue_jobs gauge");
  });
});

describe("DbImpl.poolStats", () => {
  it("reports the one SQLite connection, and no worker pool when there is none", async () => {
    const db = new DbImpl({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
    await db.ping();
    const stats = db.poolStats();
    await db.close();

    expect(stats).toEqual([{ pool: "web", used: 0, free: 1, pending: 0, max: 1 }]);
  });
});

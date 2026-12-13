import { collectMetrics, type MetricsSources } from "./collect.js";
import { metricsAccess, renderPrometheus, PROMETHEUS_CONTENT_TYPE } from "./prometheus.js";

/** I2o. The answer to GET /metrics, for scripts/main.ts to send as it is. */
export async function MetricsResponse(
  authorization: string | undefined,
  sources: MetricsSources,
  token: string | undefined = process.env.KENER_METRICS_TOKEN,
): Promise<{ status: number; contentType: string; body: string; headers?: Record<string, string> }> {
  const access = metricsAccess(authorization, token);
  if (access === "disabled") return { status: 404, contentType: "text/plain; charset=utf-8", body: "Not Found\n" };
  if (access === "denied") {
    return {
      status: 401,
      contentType: "text/plain; charset=utf-8",
      body: "Unauthorized\n",
      headers: { "WWW-Authenticate": 'Bearer realm="kener-metrics"' },
    };
  }
  return { status: 200, contentType: PROMETHEUS_CONTENT_TYPE, body: renderPrometheus(await collectMetrics(sources)) };
}

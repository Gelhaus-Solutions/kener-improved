import db from "$lib/server/db/db";
import { readLatencySeries } from "../../services/latencyPercentiles.js";
import GC from "$lib/global-constants";
import type { StatusType } from "$lib/types/status";
import type { MonitorRecord, MonitoringData, TimestampStatusCount } from "$lib/server/types/db";
<<<<<<< HEAD
import { UptimeCalculator } from "$lib/server/tool";
import { GetStatusCountsByInterval, AttachSslCacheFields } from "$lib/server/controllers/monitorsController";
import type { MonitorBarResponse } from "./get";
import { ResolveSslExpiresAtMs } from "$lib/clientTools";
import { toZonedTime, fromZonedTime } from "date-fns-tz";
import { startOfDay, getUnixTime } from "date-fns";

/**
 * End of today in `timeZone`, as UTC seconds. This is the bar's right-hand edge,
 * and it decides where every day bucket falls.
 *
 * The browser computes the same value from the viewer's timezone in
 * `$lib/client/layoutClientData`. Kept identical on purpose: a server render and
 * a client render of the same bar must agree, or the bars shift by a day.
 * IANA offsets include :30 and :45, so this cannot be integer arithmetic on a
 * UTC day.
 */
export const endOfDayAtTz = (timeZone: string): number => {
  const now = new Date();
  const startOfDayInUTC = fromZonedTime(startOfDay(toZonedTime(now, timeZone)), timeZone);
  return getUnixTime(startOfDayInUTC) + 86400;
};
=======
import { UptimeCalculator, ValidateURL } from "$lib/server/tool";
import type { MonitorBarResponse } from "./get";
import { FormatMonitorValue, IsReading, ResolveMonitorValueDisplay, ResolveSslExpiresAtMs } from "$lib/clientTools";
import { AttachSslCacheFields } from "$lib/server/controllers/monitorsController";
import { localDayStarts } from "$lib/zonedClock";
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174

interface ParsedMonitorSettings {
  uptime_formula_numerator?: string;
  uptime_formula_denominator?: string;
}

export const parseMonitorSettings = (value: string | null): ParsedMonitorSettings => {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as ParsedMonitorSettings;
    return parsed || {};
  } catch {
    return {};
  }
};

/**
 * Parses an integer query param, falling back when it is missing or not a whole
 * integer (e.g. "NaN", "30abc", "1.5").
 *
 * Digit strings too large for an exact integer ("9".repeat(21)) also fall back:
 * they survive the pattern but `parseInt` returns 1e21, and `days` is used as a
 * loop bound in `fillMissingUptimeData`.
 */
export const parseIntParam = (value: string | null, fallback: number): number => {
  const trimmed = value?.trim();
  if (!trimmed || !/^[+-]?\d+$/.test(trimmed)) return fallback;
  const parsed = parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
};

/** The start of each daily bar, then the end of the last one: local days, or 24-hour steps when Intl cannot resolve `timezone`. */
export const getDayStarts = (days: number, endOfDayTodayAtTz: number, timezone: string | null): number[] => {
  try {
    // The visitor sends this name in any letter case, and the formatter caches keep one entry per spelling.
    const { timeZone } = new Intl.DateTimeFormat("en-US", { timeZone: String(timezone) }).resolvedOptions();
    return localDayStarts(timeZone, endOfDayTodayAtTz - 1, days);
  } catch {
    return Array.from({ length: days + 1 }, (_, day) => endOfDayTodayAtTz - (days - day) * 86400);
  }
};

/** Calls `query` once per run of days with the same length, because one query can only count equal intervals. */
export const queryByDay = async <T>(
  dayStarts: number[],
  query: (start: number, dayLength: number, days: number) => Promise<T[]>,
): Promise<T[]> => {
  const runs: { start: number; dayLength: number; days: number }[] = [];
  for (const [day, start] of dayStarts.slice(0, -1).entries()) {
    const dayLength = dayStarts[day + 1] - start;
    const run = runs.at(-1);
    if (run?.dayLength === dayLength) run.days++;
    else runs.push({ start, dayLength, days: 1 });
  }
  return (await Promise.all(runs.map((run) => query(run.start, run.dayLength, run.days)))).flat();
};

const fillMissingUptimeData = (rawUptimeData: TimestampStatusCount[], dayStarts: number[]): TimestampStatusCount[] => {
  const uptimeData: TimestampStatusCount[] = [];
  const uptimeDataMap = new Map(rawUptimeData.map((d) => [d.ts, d]));

  for (const ts of dayStarts.slice(0, -1)) {
    const data = uptimeDataMap.get(ts);
    if (data) {
      uptimeData.push(data);
    } else {
      uptimeData.push({
        ts,
        countOfUp: 0,
        countOfDown: 0,
        countOfDegraded: 0,
        countOfMaintenance: 0,
        avgLatency: 0,
        latencyCount: 0,
        maxLatency: 0,
        minLatency: 0,
      });
    }
  }

  return uptimeData;
};

export const buildMonitorBarResponse = async (
  monitor: MonitorRecord,
  dayStarts: number[],
): Promise<MonitorBarResponse> => {
<<<<<<< HEAD
  const startTime = endOfDayTodayAtTz - days * 24 * 60 * 60;
  const isSsl = monitor.monitor_type === "SSL";
  // Through the controller rather than straight to the repository (I9): that is
  // where the rollup read path, its cache and the raw-SQL fallback live, and a
  // second call site reaching past it would quietly keep scanning 129,600 rows
  // per monitor while the other one did not.
  const [rawUptimeData, latestData] = await Promise.all([
    GetStatusCountsByInterval(monitor.tag, startTime, 86400, days),
    latestStatus && !isSsl ? Promise.resolve(null) : db.getLatestMonitoringData(monitor.tag),
=======
  const [rawUptimeData, latestData] = await Promise.all([
    queryByDay(dayStarts, (start, dayLength, days) =>
      db.getStatusCountsByInterval(monitor.tag, start, dayLength, days),
    ),
    db.getLatestMonitoringData(monitor.tag),
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
  ]);
  const latest = monitor.monitor_type === "SSL" ? await AttachSslCacheFields(latestData) : latestData;

  const response = buildMonitorBarResponseFromRawData(
    monitor,
    rawUptimeData,
    dayStarts,
    (latest?.status as StatusType) || GC.NO_DATA,
    latest,
  );

  // B4: the window's percentiles, merged from the histograms.
  //
  // **Only on this path, never in `buildMonitorBarResponseFromRawData`.** That
  // function is synchronous and is what the batch endpoint calls for up to a
  // hundred monitors at once; giving it a percentile read would turn one page
  // render into a hundred extra queries. This path serves a single monitor - the
  // embeds and the single-bar endpoint - where one more query is the right price
  // for a real number.
  //
  // A failure here costs the percentiles and not the bar: the uptime figures are
  // already computed above and a monitor whose rollups are not backfilled simply
  // has none to report.
  try {
    const series = await readLatencySeries({
      monitorTag: monitor.tag,
      startTimestamp: startTime,
      intervalSeconds: 86400,
      points: days,
    });
    const round = (value: number | null) => (value === null ? null : Math.round(value));
    if (series.range.count > 0) {
      response.latencyPercentiles = {
        p50: round(series.range.p50),
        p90: round(series.range.p90),
        p95: round(series.range.p95),
        p99: round(series.range.p99),
      };
    }
  } catch {
    // Left absent, which is what the optional field means.
  }

  return response;
};

/**
 * Returns the Service URL for a public link, or null. Only absolute http and https URLs are linked.
 * A user name and password are removed, because every visitor receives this value.
 */
export const publicServiceUrl = (value: string | null | undefined): string | null => {
  if (!value || !ValidateURL(value)) return null;
  const url = new URL(value);
  url.username = "";
  url.password = "";
  return url.href;
};

export const buildMonitorBarResponseFromRawData = (
  monitor: MonitorRecord,
  rawUptimeData: TimestampStatusCount[],
  dayStarts: number[],
  latestStatus?: StatusType,
  latestData?: MonitoringData | null,
): MonitorBarResponse => {
  const isSsl = monitor.monitor_type === "SSL";
  const monitorSettings = parseMonitorSettings(monitor.monitor_settings_json);
  const display = ResolveMonitorValueDisplay(monitor.monitor_settings_json);
  const uptimeCalculationResult = UptimeCalculator(
    rawUptimeData,
    monitorSettings.uptime_formula_numerator,
    monitorSettings.uptime_formula_denominator,
    display,
  );
  const current = latestData?.latency;

  return {
    name: monitor.name,
    description: monitor.description || "",
    image: monitor.image || null,
    externalUrl: publicServiceUrl(monitor.external_url),
    currentStatus: latestStatus || GC.NO_DATA,
    uptime: uptimeCalculationResult.uptime,
    uptimeData: fillMissingUptimeData(rawUptimeData, dayStarts),
    fromTimeStamp: dayStarts[0],
    toTimeStamp: dayStarts[dayStarts.length - 1] - 1,
    avgLatency: uptimeCalculationResult.avgLatency,
    maxLatency: uptimeCalculationResult.maxLatency,
    minLatency: uptimeCalculationResult.minLatency,
    currentLatency: IsReading(current, display) ? FormatMonitorValue(current, display) : "",
    monitorType: monitor.monitor_type,
    display,
    sslExpiresAt: isSsl ? ResolveSslExpiresAtMs(latestData) : null,
    sslTrusted: isSsl ? (latestData?.cert_trusted ?? null) : null,
    issuerCn: isSsl ? (latestData?.issuer_cn ?? null) : null,
    issuerO: isSsl ? (latestData?.issuer_o ?? null) : null,
  };
};

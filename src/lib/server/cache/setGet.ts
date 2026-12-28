import type { MonitoringData } from "../types/db.js";
<<<<<<< HEAD
import { setCache, getCache, deleteCache } from "./cache.js";
import { IsStandby } from "../standby/config.js";
=======
import { setCache, addCache, getCache, deleteCache } from "./cache.js";
>>>>>>> 2abd6209dc4f44e491448a8219db3c56a77d8642
export async function SetLastMonitoringValue(tag: string, value: MonitoringData): Promise<void> {
  await setCache<MonitoringData>(tag + ":last_status", value, 86400); //set ttl to 1 day
}

export async function GetLastMonitoringValue(
  tag: string,
  fetcher?: () => Promise<MonitoringData | undefined | null> | MonitoringData | undefined | null,
): Promise<MonitoringData | null> {
  // No worker refreshes this on a standby, and a day-old copy would outlive its data going stale.
  if (IsStandby()) return (await fetcher?.()) ?? null;
  return await getCache<MonitoringData>(tag + ":last_status", fetcher, 86400);
}

/**
 * B11. What the last ping told us. `exitCode` and `durationMs` are optional
 * because a plain GET carries neither, and because values cached before B11
 * have only the timestamp. Absent means "the job did not say", never "zero".
 */
export interface LastHeartbeat {
  timestamp: number;
  exitCode?: number;
  durationMs?: number;
}

//function to set heartbeat value in cache
export async function SetLastHeartbeat(
  tag: string,
  timestamp: number,
  extra?: { exitCode?: number; durationMs?: number },
): Promise<void> {
  const value: LastHeartbeat = { timestamp };
  if (extra?.exitCode !== undefined) value.exitCode = extra.exitCode;
  if (extra?.durationMs !== undefined) value.durationMs = extra.durationMs;
  await setCache<LastHeartbeat>("last_heartbeat:" + tag, value, 45 * 86400); //set ttl to 45 days
}

// Keeps the result of the database search for 1 hour, so that a check does not search again each time.
// timestamp null: the search found no heartbeat. A heartbeat that arrived during the search stays.
export async function AddSearchedHeartbeat(tag: string, timestamp: number | null): Promise<void> {
  await addCache<{ timestamp: number | null }>("last_heartbeat:" + tag, { timestamp }, 3600);
}

//function to get heartbeat value from cache
<<<<<<< HEAD
export async function GetLastHeartbeat(tag: string): Promise<LastHeartbeat | null> {
  return await getCache<LastHeartbeat>("last_heartbeat:" + tag, undefined, 45 * 86400);
=======
export async function GetLastHeartbeat(tag: string): Promise<{ timestamp: number | null } | null> {
  return await getCache<{ timestamp: number | null }>("last_heartbeat:" + tag, undefined, 45 * 86400);
>>>>>>> 2abd6209dc4f44e491448a8219db3c56a77d8642
}

export async function DeleteMonitorCaches(tag: string): Promise<void> {
  await deleteCache(tag + ":last_status");
  await deleteCache("last_heartbeat:" + tag);
}

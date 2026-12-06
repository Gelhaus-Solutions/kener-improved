import db from "../db/db.js";
import GC from "../../global-constants.js";
import { GetMonitorsParsed, UpdateMonitor } from "../controllers/monitorsController.js";
import type { FoldMonitor, FoldPlan } from "./fold.js";

/**
 * B12d. Carrying out a fold, and undoing it.
 *
 * **Tags never change in either direction.** `monitoring_data` is keyed by
 * `monitor_tag`, and the tag is also the cache key, the queue job id and a
 * foreign key target five times over, so the members become endpoints in place
 * rather than being recreated. Every bar they have survives, and an unfold hands
 * the same monitors back.
 */

/** How long the copy that makes an unfold possible is kept. */
export const FOLD_RETENTION_SECONDS = 30 * 24 * 60 * 60;

type Parsed = Record<string, unknown> & { id: number | string; tag: string };

/** A monitor as `UpdateMonitor` wants it: JSON columns as text, the id a number. */
function forUpdate(monitor: Parsed, overrides: Record<string, unknown>): never {
  const merged = { ...monitor, ...overrides } as Record<string, unknown>;
  const settings = merged.monitor_settings_json;
  return {
    ...merged,
    id: Number(monitor.id),
    type_data: typeof merged.type_data === "string" ? merged.type_data : JSON.stringify(merged.type_data ?? {}),
    monitor_settings_json: typeof settings === "string" ? settings : JSON.stringify(settings ?? {}),
  } as never;
}

async function load(tag: string): Promise<Parsed | undefined> {
  return (await GetMonitorsParsed({ tag }))[0] as Parsed | undefined;
}

export interface StoredParent {
  monitor_type: string;
  type_data: Record<string, unknown>;
  cron: string | null;
  confirmation_threshold: number | null;
  include_degraded_in_downtime: string | null;
  day_degraded_minimum_count: number | null;
  day_down_minimum_count: number | null;
}

export interface StoredMember {
  tag: string;
  weight: number;
  region_id: number;
  was_hidden: string;
}

/** Folds `parent` in place. The plan must have no blockers. */
export async function applyFold(
  parentTag: string,
  plan: FoldPlan,
  parent: FoldMonitor,
  groupMembers: Array<{ tag: string; weight: number }>,
  members: Map<string, FoldMonitor>,
  nowSeconds: number,
): Promise<void> {
  if (!plan.shared) throw new Error("applyFold needs a plan without blockers");

  const previousParent: StoredParent = {
    monitor_type: parent.monitor_type,
    type_data: parent.type_data,
    cron: parent.cron,
    confirmation_threshold: parent.confirmation_threshold,
    include_degraded_in_downtime: parent.include_degraded_in_downtime,
    day_degraded_minimum_count: parent.day_degraded_minimum_count,
    day_down_minimum_count: parent.day_down_minimum_count,
  };
  const regionByTag = new Map(plan.endpoints.map((endpoint) => [endpoint.tag, endpoint.region_id]));
  const previousMembers: StoredMember[] = groupMembers.map((member) => ({
    tag: member.tag,
    weight: member.weight,
    region_id: regionByTag.get(member.tag)!,
    was_hidden: members.get(member.tag)!.is_hidden,
  }));

  // The copy first: whatever fails after this point can still be put back.
  await db.addFold({
    parentTag,
    previousParent,
    previousMembers,
    expiresAt: nowSeconds + FOLD_RETENTION_SECONDS,
  });

  try {
    for (const endpoint of plan.endpoints) {
      const member = await load(endpoint.tag);
      if (!member) throw new Error(`"${endpoint.tag}" disappeared during the fold`);
      await UpdateMonitor(forUpdate(member, { is_hidden: GC.YES }));
      await db.addRegionTarget({ parentTag, childTag: endpoint.tag, regionId: endpoint.region_id });
    }

    // Last, because flipping the type is what makes the scheduler treat it as a
    // service: until then it is still a group whose members are merely hidden.
    const current = await load(parentTag);
    if (!current) throw new Error(`"${parentTag}" disappeared during the fold`);
    await UpdateMonitor(
      forUpdate(current, {
        monitor_type: "MULTI_REGION",
        type_data: plan.shared.type_data,
        cron: plan.shared.cron,
        confirmation_threshold: plan.shared.confirmation_threshold,
        include_degraded_in_downtime: plan.shared.include_degraded_in_downtime,
        day_degraded_minimum_count: plan.shared.day_degraded_minimum_count,
        day_down_minimum_count: plan.shared.day_down_minimum_count,
      }),
    );
  } catch (error) {
    // Best effort, and loud about it: a failed rollback must not hide the
    // failure that caused it.
    try {
      await revertFold(parentTag);
    } catch (rollback) {
      console.error(`multi-region fold of "${parentTag}" failed and could not be rolled back:`, rollback);
    }
    throw error;
  }
}

export interface RevertResult {
  restored_members: string[];
  /** Stored members that no longer exist and were left out of the group. */
  dropped_members: string[];
  /** Endpoints added after the fold; detached and deactivated, history kept. */
  deactivated_endpoints: string[];
}

/**
 * Restores a folded service to the GROUP it was.
 *
 * Reads the stored copy, so it is also the rollback of a half-finished fold.
 */
export async function revertFold(parentTag: string): Promise<RevertResult> {
  const fold = await db.getFold(parentTag);
  if (!fold) throw new Error(`no stored fold for "${parentTag}"`);

  const previousParent = JSON.parse(fold.previous_parent) as StoredParent;
  const stored = JSON.parse(fold.previous_members) as StoredMember[];
  const storedTags = new Set(stored.map((member) => member.tag));

  const result: RevertResult = { restored_members: [], dropped_members: [], deactivated_endpoints: [] };

  // Endpoints added after the fold are not in the stored list. They are kept
  // (their bars stay) but stop being checked, as `setMultiRegionEndpoints` does
  // for a removed region.
  for (const target of await db.getRegionTargets(parentTag)) {
    if (storedTags.has(target.child_tag)) continue;
    const orphan = await load(target.child_tag);
    if (orphan) await UpdateMonitor(forUpdate(orphan, { status: "INACTIVE" }));
    result.deactivated_endpoints.push(target.child_tag);
  }

  for (const member of stored) {
    const monitor = await load(member.tag);
    if (!monitor) {
      result.dropped_members.push(member.tag);
      continue;
    }
    await UpdateMonitor(forUpdate(monitor, { is_hidden: member.was_hidden }));
    result.restored_members.push(member.tag);
  }

  await db.removeRegionTargetsForParent(parentTag);

  const typeData = { ...previousParent.type_data } as Record<string, unknown> & {
    monitors?: Array<{ tag: string; weight: number }>;
  };
  const kept = (typeData.monitors ?? []).filter((member) => !result.dropped_members.includes(member.tag));
  if (result.dropped_members.length > 0 && kept.length > 0) {
    // A member that vanished leaves weights that no longer sum to 1.
    const weight = Math.round((1 / kept.length) * 1000) / 1000;
    kept.forEach((member, i) => {
      member.weight = i === kept.length - 1 ? Math.round((1 - weight * (kept.length - 1)) * 1000) / 1000 : weight;
    });
  }
  typeData.monitors = kept;

  const parent = await load(parentTag);
  if (!parent) throw new Error(`"${parentTag}" does not exist`);
  await UpdateMonitor(
    forUpdate(parent, {
      monitor_type: previousParent.monitor_type,
      type_data: typeData,
      cron: previousParent.cron,
      confirmation_threshold: previousParent.confirmation_threshold,
      include_degraded_in_downtime: previousParent.include_degraded_in_downtime,
      day_degraded_minimum_count: previousParent.day_degraded_minimum_count,
      day_down_minimum_count: previousParent.day_down_minimum_count,
      status: kept.length < 2 ? "INACTIVE" : parent.status,
    }),
  );

  await db.removeFold(parentTag);
  return result;
}

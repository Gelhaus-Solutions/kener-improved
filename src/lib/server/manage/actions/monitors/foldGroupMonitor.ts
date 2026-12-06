import db from "$lib/server/db/db.js";
import { GetMonitorsParsed } from "$lib/server/controllers/monitorsController.js";
import { planFold, type FoldMonitor } from "$lib/server/regions/fold.js";
import { applyFold } from "$lib/server/regions/foldApply.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  monitor_tag?: string;
  /** Which region each member of the group is in. */
  members?: Array<{ tag?: string; region_id?: number }>;
  /** Absent or false is a dry run: the plan and what it would touch, no writes. */
  confirm?: boolean;
}

/**
 * B12d. Folds an existing GROUP monitor and its members into one multi-region
 * service.
 *
 * **An operator action, never a migration.** Kener cannot know that api-eu,
 * api-us and api-ap are one service rather than three; the operator points at a
 * group and says so. The members become the regional endpoints in place (tags
 * unchanged, so every bar survives), the group becomes the service, and the old
 * member list and weights are kept for 30 days so `unfoldMultiRegionMonitor`
 * can put it back.
 *
 * Without `confirm` it only reports: blockers, warnings (the weights that will
 * not survive), and every place that names a member and would go quiet. Nothing
 * is rewritten; the operator confirms knowing.
 */
export default {
  action: "foldGroupMonitor",
  audit: { targetType: "monitor" },
  handler: async (data: Payload) => {
    const parentTag = String(data.monitor_tag ?? "").trim();
    if (!parentTag) throw new ActionError(400, "monitor_tag is required");

    const nowSeconds = Math.floor(Date.now() / 1000);
    await db.purgeExpiredFolds(nowSeconds);

    const parent = (await GetMonitorsParsed({ tag: parentTag }))[0] as unknown as FoldMonitor | undefined;
    if (!parent) throw new ActionError(404, "That monitor does not exist");
    if (parent.monitor_type === "MULTI_REGION") {
      throw new ActionError(409, "That monitor is already a multi-region service");
    }

    const groupMembers = (
      parent.monitor_type === "GROUP" && Array.isArray(parent.type_data?.monitors)
        ? (parent.type_data.monitors as Array<{ tag: string; weight: number }>)
        : []
    ).map((member) => ({ tag: String(member.tag), weight: Number(member.weight) }));

    const members = new Map<string, FoldMonitor>();
    for (const { tag } of groupMembers) {
      const monitor = (await GetMonitorsParsed({ tag }))[0] as unknown as FoldMonitor | undefined;
      if (monitor) members.set(tag, monitor);
    }

    const mapping = (Array.isArray(data.members) ? data.members : []).map((entry) => ({
      tag: String(entry.tag ?? ""),
      region_id: Number(entry.region_id),
    }));

    const plan = planFold({
      parent,
      groupMembers,
      members,
      mapping,
      regions: await db.getMergeRegions(),
      existingEndpointTags: await db.getAllRegionTargetChildTags(),
    });

    const surfaces = await db.getSurfacesForMonitors(
      groupMembers.map((member) => member.tag),
      parentTag,
    );
    const summary: Record<string, number> = {};
    for (const surface of surfaces) summary[surface.kind] = (summary[surface.kind] ?? 0) + 1;

    const ok = plan.blockers.length === 0;
    const report = {
      dry_run: data.confirm !== true,
      ok,
      blockers: plan.blockers,
      warnings: plan.warnings,
      differences: plan.differences,
      endpoints: plan.endpoints,
      surfaces,
      surface_summary: summary,
    };

    if (data.confirm !== true) return report;
    if (!ok) throw new ActionError(409, `The fold cannot run: ${plan.blockers[0].message}`);

    await applyFold(parentTag, plan, parent, groupMembers, members, nowSeconds);
    return { ...report, dry_run: false, folded: true };
  },
} satisfies ActionDefinition<Payload>;

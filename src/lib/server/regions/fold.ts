/**
 * B12d. Can this GROUP monitor be folded into one multi-region service, and what
 * would the fold do?
 *
 * **Pure, and the dry run is this function's answer.** Nothing here reads a
 * database or writes anything: the action gathers the monitors and the region
 * catalogue and passes them in, and the same plan a dry run shows is the one the
 * confirmed fold carries out. A planner that could drift from what it then does
 * is the failure the dry run exists to prevent.
 *
 * Decided by Enno (KENER-157): members that differ beyond the URL refuse the
 * fold (the model is one shared configuration), weights that are not equal are
 * said out loud, and the operator maps every member to a region because a region
 * cannot be read back out of a tag.
 */

export interface FoldMonitor {
  tag: string;
  name: string;
  status: string;
  monitor_type: string;
  cron: string | null;
  is_hidden: string;
  type_data: Record<string, unknown>;
  confirmation_threshold: number | null;
  include_degraded_in_downtime: string | null;
  day_degraded_minimum_count: number | null;
  day_down_minimum_count: number | null;
}

export interface FoldRegion {
  id: number;
  code: string;
  name: string;
  usable_as_target: number | boolean;
}

export interface FoldInput {
  parent: FoldMonitor;
  /** The group's member list as stored: tag and weight. */
  groupMembers: Array<{ tag: string; weight: number }>;
  /** The member monitors that exist, by tag. A missing tag is a dangling member. */
  members: Map<string, FoldMonitor>;
  /** The operator's mapping of each member to a region. */
  mapping: Array<{ tag: string; region_id: number }>;
  regions: FoldRegion[];
  /** Members that already belong to some multi-region service. */
  existingEndpointTags: Set<string>;
}

export interface FoldFinding {
  code: string;
  message: string;
  tag?: string;
}

export interface FoldPlan {
  blockers: FoldFinding[];
  warnings: FoldFinding[];
  /** Null while there is a blocker. */
  shared: {
    type_data: Record<string, unknown>;
    cron: string | null;
    confirmation_threshold: number | null;
    include_degraded_in_downtime: string | null;
    day_degraded_minimum_count: number | null;
    day_down_minimum_count: number | null;
  } | null;
  endpoints: Array<{ tag: string; region_id: number; region_code: string; address: string }>;
  /** Fields that differ between members, for the dry run. */
  differences: Array<{ field: string; values: Array<{ tag: string; value: unknown }> }>;
}

/** The endpoint type a fold supports. Mirrors `setMultiRegionEndpoints`. */
export const FOLDABLE_TYPE = "API";
const ADDRESS_FIELD = "url";

/** Monitor columns that must agree across members, besides `type_data`. */
const COMPARED_COLUMNS = [
  "cron",
  "confirmation_threshold",
  "include_degraded_in_downtime",
  "day_degraded_minimum_count",
  "day_down_minimum_count",
] as const;

/** JSON with sorted keys, so two objects built in a different order compare equal. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Weights within this of each other count as equal; the editor rounds to 3 places. */
const WEIGHT_TOLERANCE = 0.0015;

export function planFold(input: FoldInput): FoldPlan {
  const blockers: FoldFinding[] = [];
  const warnings: FoldFinding[] = [];
  const differences: FoldPlan["differences"] = [];
  const empty: FoldPlan = { blockers, warnings, shared: null, endpoints: [], differences };

  if (input.parent.monitor_type !== "GROUP") {
    blockers.push({ code: "not_group", message: "Only a group monitor can be folded into a multi-region service" });
    return empty;
  }
  if (input.groupMembers.length === 0) {
    blockers.push({ code: "empty_group", message: "The group has no members to fold" });
    return empty;
  }

  const regionById = new Map(input.regions.map((region) => [region.id, region]));
  const mappingByTag = new Map<string, number>();
  const memberTags = new Set(input.groupMembers.map((member) => member.tag));

  for (const entry of input.mapping) {
    if (!memberTags.has(entry.tag)) {
      blockers.push({
        code: "mapping_unknown_tag",
        tag: entry.tag,
        message: `"${entry.tag}" is not a member of this group`,
      });
      continue;
    }
    if (mappingByTag.has(entry.tag)) {
      blockers.push({ code: "mapping_duplicate_tag", tag: entry.tag, message: `"${entry.tag}" is mapped twice` });
      continue;
    }
    mappingByTag.set(entry.tag, Number(entry.region_id));
  }

  const usedRegions = new Map<number, string>();
  const present: FoldMonitor[] = [];

  for (const { tag } of input.groupMembers) {
    const monitor = input.members.get(tag);
    if (!monitor) {
      blockers.push({ code: "member_missing", tag, message: `"${tag}" is in the group but does not exist` });
      continue;
    }
    if (monitor.monitor_type !== FOLDABLE_TYPE) {
      blockers.push({
        code: "member_not_api",
        tag,
        message: `"${tag}" is a ${monitor.monitor_type} monitor; only ${FOLDABLE_TYPE} monitors can be regional endpoints`,
      });
    }
    if (input.existingEndpointTags.has(tag)) {
      blockers.push({ code: "member_is_endpoint", tag, message: `"${tag}" already belongs to a multi-region service` });
    }
    if (monitor.status !== "ACTIVE") {
      warnings.push({ code: "member_inactive", tag, message: `"${tag}" is not active and is not being checked` });
    }

    const regionId = mappingByTag.get(tag);
    if (regionId === undefined) {
      blockers.push({ code: "member_unmapped", tag, message: `"${tag}" has no region` });
    } else {
      const region = regionById.get(regionId);
      if (!region) {
        blockers.push({ code: "region_unknown", tag, message: `Region ${regionId} does not exist` });
      } else if (!region.usable_as_target) {
        blockers.push({
          code: "region_not_deployable",
          tag,
          message: `"${region.name}" is not marked as a place a service can be deployed`,
        });
      } else if (usedRegions.has(regionId)) {
        blockers.push({
          code: "region_duplicate",
          tag,
          message: `"${region.name}" is the region of both "${usedRegions.get(regionId)}" and "${tag}"`,
        });
      } else {
        usedRegions.set(regionId, tag);
      }
    }
    present.push(monitor);
  }

  // Compare everything but the address. Only API members are comparable.
  const comparable = present.filter((monitor) => monitor.monitor_type === FOLDABLE_TYPE);
  const strip = (monitor: FoldMonitor) => {
    const { [ADDRESS_FIELD]: _address, endpointType: _type, ...rest } = monitor.type_data ?? {};
    return rest;
  };
  if (comparable.length > 1) {
    const first = comparable[0];
    const settingKeys = new Set<string>();
    for (const monitor of comparable) for (const key of Object.keys(strip(monitor))) settingKeys.add(key);

    const check = (field: string, read: (monitor: FoldMonitor) => unknown) => {
      if (comparable.every((monitor) => stable(read(monitor)) === stable(read(first)))) return;
      differences.push({ field, values: comparable.map((monitor) => ({ tag: monitor.tag, value: read(monitor) })) });
    };
    for (const key of [...settingKeys].sort()) check(`type_data.${key}`, (monitor) => strip(monitor)[key]);
    for (const column of COMPARED_COLUMNS) check(column, (monitor) => monitor[column]);

    for (const difference of differences) {
      blockers.push({
        code: "settings_differ",
        message: `Members differ in ${difference.field}; align them before folding`,
      });
    }
  }

  // The weights do not survive: the rollup is a fixed rule with no weights.
  const weights = input.groupMembers.map((member) => Number(member.weight));
  if (weights.some((weight) => Math.abs(weight - weights[0]) > WEIGHT_TOLERANCE)) {
    warnings.push({
      code: "weights_lost",
      message: `Members carry unequal weights (${input.groupMembers
        .map((member) => `${member.tag} ${member.weight}`)
        .join(", ")}). The service's status is one fixed rule without weights and will roll up differently`,
    });
  }

  if (blockers.length > 0 || comparable.length === 0) return empty;

  const first = comparable[0];
  const endpoints = input.groupMembers.map(({ tag }) => {
    const monitor = input.members.get(tag)!;
    const region = regionById.get(mappingByTag.get(tag)!)!;
    return {
      tag,
      region_id: region.id,
      region_code: region.code,
      address: String(monitor.type_data?.[ADDRESS_FIELD] ?? ""),
    };
  });
  for (const endpoint of endpoints) {
    if (!endpoint.address.trim()) {
      blockers.push({ code: "member_no_address", tag: endpoint.tag, message: `"${endpoint.tag}" has no URL` });
    }
  }
  if (blockers.length > 0) return empty;

  return {
    blockers,
    warnings,
    differences,
    endpoints,
    shared: {
      type_data: { ...strip(first), endpointType: FOLDABLE_TYPE },
      cron: first.cron,
      confirmation_threshold: first.confirmation_threshold,
      include_degraded_in_downtime: first.include_degraded_in_downtime,
      day_degraded_minimum_count: first.day_degraded_minimum_count,
      day_down_minimum_count: first.day_down_minimum_count,
    },
  };
}

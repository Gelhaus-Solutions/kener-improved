import { COMPONENT_IMPACTS, monitorImpactFor, type ComponentImpact } from "../../incidents/impact.js";
import type {
  ReportNote,
  StatuspageComponent,
  StatuspageData,
  StatuspageIncident,
  StatuspageIncidentUpdate,
} from "./types.js";

/**
 * What an import would do, computed without touching anything (KENER-99).
 *
 * Pure on purpose: the dry run and the real run are the same function, so what
 * the dry run shows is what the run does, and nothing in here can write.
 */

export const SOURCE = "statuspage";

export type PlanAction = "create" | "exists";

/** What an earlier run left behind for one source row. */
export interface RefTarget {
  local_id: number | null;
  local_key: string | null;
}

export const refKey = (kind: string, externalId: string): string => `${kind}:${externalId}`;

export interface PlannedMonitor {
  external_id: string;
  kind: "component" | "group";
  action: PlanAction;
  name: string;
  description: string | null;
  tag: string;
  slug: string;
  /** For a group, its members' source ids, in order. */
  members: string[];
}

export interface PlannedComment {
  comment: string;
  state: string;
  commented_at: number;
}

export interface PlannedIncident {
  external_id: string;
  action: PlanAction;
  title: string;
  start: number;
  end: number;
  severity: string;
  components: Array<{ external_id: string; component_impact: ComponentImpact }>;
  comments: PlannedComment[];
  /** False when the overlay would pass the row cap; the incident is still recorded. */
  write_timeline: boolean;
  overlay_rows: number;
}

export interface PlannedMaintenance {
  external_id: string;
  action: PlanAction;
  title: string;
  description: string | null;
  start: number;
  end: number;
  components: string[];
  updates: Array<{ text: string; posted_at: number; status: string }>;
}

export interface PlannedPage {
  path: string;
  title: string;
  header: string;
}

export interface ImportPlan {
  page: PlannedPage | null;
  /** Page order: each group and ungrouped component by position, a group's members after it. */
  monitors: PlannedMonitor[];
  incidents: PlannedIncident[];
  maintenances: PlannedMaintenance[];
  /** Rows that were in the export and will not be written, each with its reason. */
  skipped: ReportNote[];
  /** Rows written with less than the source held, each with what was lost. */
  lossy: ReportNote[];
}

export interface PlanOptions {
  /** The org's `tag_prefix`, empty on the default org. */
  tagPrefix: string;
  /** Every monitor tag already in the org. */
  existingTags: ReadonlySet<string>;
  /** Source rows an earlier run already wrote and that still exist, by `refKey`. */
  refs: ReadonlyMap<string, RefTarget>;
  page: PlannedPage | null;
  limits: { maxWindowSeconds: number; maxRows: number };
}

const IMPACT_FROM_STATUS: Record<string, ComponentImpact> = {
  operational: "OPERATIONAL",
  under_maintenance: "UNDER_MAINTENANCE",
  degraded_performance: "DEGRADED_PERFORMANCE",
  partial_outage: "PARTIAL_OUTAGE",
  major_outage: "MAJOR_OUTAGE",
};

/** An incident's overall impact, used only where the export has no per-component change. */
const IMPACT_FROM_INCIDENT: Record<string, ComponentImpact> = {
  none: "OPERATIONAL",
  minor: "DEGRADED_PERFORMANCE",
  major: "PARTIAL_OUTAGE",
  critical: "MAJOR_OUTAGE",
  maintenance: "UNDER_MAINTENANCE",
};

const SEVERITY_FROM_IMPACT: Record<string, string> = {
  none: "NONE",
  minor: "MINOR",
  major: "MAJOR",
  critical: "CRITICAL",
  maintenance: "MAINTENANCE",
};

const STATE_FROM_STATUS: Record<string, string> = {
  investigating: "INVESTIGATING",
  identified: "IDENTIFIED",
  monitoring: "MONITORING",
  resolved: "RESOLVED",
  postmortem: "RESOLVED",
};

const STATE_ORDER = ["INVESTIGATING", "IDENTIFIED", "MONITORING", "RESOLVED"];

const MAINTENANCE_STATUS_FROM_UPDATE: Record<string, string> = {
  scheduled: "SCHEDULED",
  in_progress: "ONGOING",
  verifying: "ONGOING",
  completed: "COMPLETED",
};

const MAINTENANCE_STATUSES = new Set(["scheduled", "in_progress", "verifying", "completed"]);

export function parseSeconds(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** A tag segment: lowercase letters, digits, hyphens and underscores, starting and ending alphanumeric. */
export function slugify(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug === "" ? "component" : slug;
}

export function isMaintenance(incident: StatuspageIncident): boolean {
  return Boolean(incident.scheduled_for) || incident.impact === "maintenance";
}

function ranked(impact: ComponentImpact): number {
  return COMPONENT_IMPACTS.indexOf(impact);
}

function worse(a: ComponentImpact, b: ComponentImpact): ComponentImpact {
  return ranked(b) > ranked(a) ? b : a;
}

function updateTime(update: StatuspageIncidentUpdate): number | null {
  return parseSeconds(update.display_at) ?? parseSeconds(update.created_at);
}

function groupMemberIds(group: StatuspageComponent, all: StatuspageComponent[]): string[] {
  const listed = group.components ?? [];
  const byParent = all.filter((c) => !c.group && c.group_id === group.id).map((c) => c.id);
  return [...new Set([...listed, ...byParent])];
}

interface Components {
  monitors: PlannedMonitor[];
  /** Source id to the tag it has or will have. */
  tagOf: Map<string, string>;
}

function planComponents(
  data: StatuspageData,
  options: PlanOptions,
  skipped: ReportNote[],
  lossy: ReportNote[],
): Components {
  const all = data.components;
  const byId = new Map(all.map((c) => [c.id, c]));
  const taken = new Set(options.existingTags);
  const tagOf = new Map<string, string>();

  const claimTag = (name: string): { tag: string; slug: string } => {
    const base = slugify(name);
    for (let n = 1; ; n++) {
      const slug = n === 1 ? base : `${base}-${n}`;
      const tag = options.tagPrefix ? `${options.tagPrefix}_${slug}` : slug;
      if (!taken.has(tag)) {
        taken.add(tag);
        return { tag, slug };
      }
    }
  };

  const make = (c: StatuspageComponent, members: string[]): PlannedMonitor => {
    const kind = c.group ? "group" : "component";
    const ref = options.refs.get(refKey(kind, c.id));
    if (ref?.local_key) {
      tagOf.set(c.id, ref.local_key);
      const slug =
        options.tagPrefix && ref.local_key.startsWith(`${options.tagPrefix}_`)
          ? ref.local_key.slice(options.tagPrefix.length + 1)
          : ref.local_key;
      return {
        external_id: c.id,
        kind,
        action: "exists",
        name: c.name,
        description: c.description ?? null,
        tag: ref.local_key,
        slug,
        members,
      };
    }
    const { tag, slug } = claimTag(c.name);
    tagOf.set(c.id, tag);
    return {
      external_id: c.id,
      kind,
      action: "create",
      name: c.name,
      description: c.description ?? null,
      tag,
      slug,
      members,
    };
  };

  const byPosition = (a: StatuspageComponent, b: StatuspageComponent) => (a.position ?? 1e9) - (b.position ?? 1e9);
  const leaves = all.filter((c) => !c.group);
  const groups = all.filter((c) => c.group);

  const inGroup = new Set<string>();
  const groupPlans = new Map<string, string[]>();
  for (const group of groups) {
    const members = groupMemberIds(group, all)
      .map((id) => byId.get(id))
      .filter((m): m is StatuspageComponent => Boolean(m) && !m!.group)
      .sort(byPosition)
      .map((m) => m.id);
    if (members.length < 2) {
      skipped.push({
        kind: "group",
        subject: group.name,
        reason:
          members.length === 0
            ? "the group has no components in the export; nothing to roll up"
            : "a Kener group monitor needs at least two members; its one component is imported on its own",
      });
      continue;
    }
    groupPlans.set(group.id, members);
    for (const id of members) inGroup.add(id);
  }

  const topLevel = [...groups.filter((g) => groupPlans.has(g.id)), ...leaves.filter((c) => !inGroup.has(c.id))].sort(
    byPosition,
  );

  const monitors: PlannedMonitor[] = [];
  // Members first so a group's `tagOf` entries exist; page order is rebuilt below.
  const leafPlans = new Map<string, PlannedMonitor>();
  for (const leaf of leaves) leafPlans.set(leaf.id, make(leaf, []));
  for (const item of topLevel) {
    if (item.group) {
      const members = groupPlans.get(item.id)!;
      monitors.push(make(item, members));
      for (const id of members) monitors.push(leafPlans.get(id)!);
    } else {
      monitors.push(leafPlans.get(item.id)!);
    }
  }

  for (const c of leaves) {
    if (c.status && c.status !== "operational") {
      lossy.push({
        kind: "component",
        subject: c.name,
        reason: `was ${c.status} when exported; the imported monitor is up, as Kener derives live status from its own checks`,
      });
    }
    if (c.only_show_if_degraded) {
      lossy.push({
        kind: "component",
        subject: c.name,
        reason: "only_show_if_degraded has no Kener equivalent; the component is always shown",
      });
    }
    if (c.showcase === false) {
      lossy.push({
        kind: "component",
        subject: c.name,
        reason: "was hidden on the Statuspage page (showcase off); the imported monitor is shown",
      });
    }
  }

  return { monitors, tagOf };
}

function overlayRows(start: number, end: number, impacts: ComponentImpact[]): number {
  const writing = impacts.filter((impact) => monitorImpactFor(impact) !== null).length;
  return (Math.floor((end - start) / 60) + 1) * writing;
}

function planIncident(
  incident: StatuspageIncident,
  components: Components,
  options: PlanOptions,
  skipped: ReportNote[],
  lossy: ReportNote[],
): PlannedIncident | null {
  const note = (reason: string) =>
    skipped.push({ kind: "incident", subject: `${incident.name} (${incident.id})`, reason });
  const warn = (reason: string) =>
    lossy.push({ kind: "incident", subject: `${incident.name} (${incident.id})`, reason });

  const ref = options.refs.get(refKey("incident", incident.id));

  const updates = (incident.incident_updates ?? []).map((u, index) => ({ u, index, at: updateTime(u) }));
  const closedByUpdate = updates
    .filter((x) => x.u.status === "resolved" && x.at !== null)
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0];

  const start = parseSeconds(incident.started_at) ?? parseSeconds(incident.created_at);
  const end = parseSeconds(incident.resolved_at) ?? closedByUpdate?.at ?? null;

  if (ref) {
    return {
      external_id: incident.id,
      action: "exists",
      title: incident.name,
      start: start ?? 0,
      end: end ?? 0,
      severity: SEVERITY_FROM_IMPACT[incident.impact ?? ""] ?? "NONE",
      components: [],
      comments: [],
      write_timeline: false,
      overlay_rows: 0,
    };
  }

  if (!["resolved", "postmortem"].includes(incident.status ?? "")) {
    note(
      `status is "${incident.status ?? "unknown"}", not resolved. An open incident is not backfilled: it would be recorded as closed and tell nobody about a live problem. Open it in Kener instead.`,
    );
    return null;
  }
  if (start === null) {
    note("no usable start time (started_at and created_at are missing or unreadable)");
    return null;
  }
  if (end === null) {
    note("no usable end time (resolved_at and a resolved update are missing)");
    return null;
  }
  if (end < start) {
    note("it ends before it begins");
    return null;
  }
  if (end - start > options.limits.maxWindowSeconds) {
    note(
      `it lasts ${Math.round((end - start) / 86400)} days, over the ${options.limits.maxWindowSeconds / 86400}-day limit of a backfilled incident`,
    );
    return null;
  }

  // Per component, the worst state any update put it in.
  const byComponent = new Map<string, ComponentImpact>();
  let sawChange = false;
  for (const { u } of updates) {
    for (const a of u.affected_components ?? []) {
      const impact = IMPACT_FROM_STATUS[a.new_status ?? ""];
      if (!a.code || !impact) continue;
      sawChange = true;
      byComponent.set(a.code, worse(byComponent.get(a.code) ?? "OPERATIONAL", impact));
    }
  }
  if (!sawChange) {
    const fallback = IMPACT_FROM_INCIDENT[incident.impact ?? ""] ?? "DEGRADED_PERFORMANCE";
    for (const c of incident.components ?? []) byComponent.set(c.id, fallback);
    if (byComponent.size > 0) {
      warn(
        `component impact is derived from the incident's "${incident.impact ?? "unknown"}" impact; the export carries no per-component change`,
      );
    }
  } else {
    // Components attached to the incident but never changed by an update.
    for (const c of incident.components ?? []) {
      if (!byComponent.has(c.id))
        byComponent.set(c.id, IMPACT_FROM_INCIDENT[incident.impact ?? ""] ?? "DEGRADED_PERFORMANCE");
    }
  }

  const mapped: Array<{ external_id: string; component_impact: ComponentImpact }> = [];
  const unknown: string[] = [];
  for (const [id, impact] of byComponent) {
    if (components.tagOf.has(id)) mapped.push({ external_id: id, component_impact: impact });
    else unknown.push(id);
  }
  if (byComponent.size > 0 && mapped.length === 0) {
    note(
      "it names components that are not in the export, so there is nothing to attach it to. Importing it as a page-wide incident would say something the source does not",
    );
    return null;
  }
  if (unknown.length > 0)
    warn(
      `${unknown.length} component(s) named by the incident are not in the export and were left off: ${unknown.join(", ")}`,
    );

  const comments: PlannedComment[] = [];
  let clamped = 0;
  let empty = 0;
  const ordered = [...updates].sort(
    (a, b) =>
      (a.at ?? start) - (b.at ?? start) ||
      STATE_ORDER.indexOf(STATE_FROM_STATUS[a.u.status ?? ""] ?? "INVESTIGATING") -
        STATE_ORDER.indexOf(STATE_FROM_STATUS[b.u.status ?? ""] ?? "INVESTIGATING") ||
      b.index - a.index,
  );
  for (const { u, at } of ordered) {
    const body = (u.body ?? "").trim();
    if (!body) {
      empty++;
      continue;
    }
    let when = at ?? start;
    if (when < start || when > end) {
      clamped++;
      when = Math.min(Math.max(when, start), end);
    }
    comments.push({ comment: body, state: STATE_FROM_STATUS[u.status ?? ""] ?? "INVESTIGATING", commented_at: when });
  }
  if (clamped > 0) warn(`${clamped} update(s) were dated outside the incident and moved to its start or end`);
  if (empty > 0) warn(`${empty} update(s) had no text and were left out`);
  if (incident.postmortem_body) warn("the postmortem text is not imported");

  const impacts = mapped.map((m) => m.component_impact);
  const rows = overlayRows(start, end, impacts);
  const writeTimeline = rows <= options.limits.maxRows;
  if (!writeTimeline) {
    warn(
      `the bars would need ${rows.toLocaleString()} rows, over the ${options.limits.maxRows.toLocaleString()} limit; the incident is recorded without marking the bars`,
    );
  }

  return {
    external_id: incident.id,
    action: "create",
    title: incident.name,
    start,
    end,
    severity: SEVERITY_FROM_IMPACT[incident.impact ?? ""] ?? "NONE",
    components: mapped,
    comments,
    write_timeline: writeTimeline,
    overlay_rows: writeTimeline ? rows : 0,
  };
}

function planMaintenance(
  incident: StatuspageIncident,
  components: Components,
  options: PlanOptions,
  skipped: ReportNote[],
  lossy: ReportNote[],
): PlannedMaintenance | null {
  const note = (reason: string) =>
    skipped.push({ kind: "maintenance", subject: `${incident.name} (${incident.id})`, reason });
  const ref = options.refs.get(refKey("maintenance", incident.id));
  const start = parseSeconds(incident.scheduled_for);
  const end = parseSeconds(incident.scheduled_until);

  if (ref) {
    return {
      external_id: incident.id,
      action: "exists",
      title: incident.name,
      description: null,
      start: start ?? 0,
      end: end ?? 0,
      components: [],
      updates: [],
    };
  }
  if (incident.status !== "completed") {
    note(
      `status is "${incident.status ?? "unknown"}", not completed. Only finished maintenance is imported, because creating one in Kener mails its subscribers. Create it in Kener instead.`,
    );
    return null;
  }
  if (start === null || end === null || end <= start) {
    note("it has no usable scheduled_for and scheduled_until");
    return null;
  }

  const named = new Set<string>();
  for (const c of incident.components ?? []) named.add(c.id);
  for (const u of incident.incident_updates ?? []) {
    for (const a of u.affected_components ?? []) if (a.code) named.add(a.code);
  }
  const mapped = [...named].filter((id) => components.tagOf.has(id));
  if (named.size > 0 && mapped.length === 0) {
    note("it names components that are not in the export, so there is nothing to attach it to");
    return null;
  }
  if (mapped.length < named.size) {
    lossy.push({
      kind: "maintenance",
      subject: `${incident.name} (${incident.id})`,
      reason: `${named.size - mapped.length} component(s) named by the maintenance are not in the export and were left off`,
    });
  }

  const updates = (incident.incident_updates ?? [])
    .map((u) => ({
      text: (u.body ?? "").trim(),
      posted_at: updateTime(u) ?? start,
      status: MAINTENANCE_STATUS_FROM_UPDATE[u.status ?? ""] ?? "COMPLETED",
    }))
    .filter((u) => u.text !== "")
    .sort((a, b) => a.posted_at - b.posted_at);
  const dropped = (incident.incident_updates ?? []).length - updates.length;
  if (dropped > 0) {
    lossy.push({
      kind: "maintenance",
      subject: `${incident.name} (${incident.id})`,
      reason: `${dropped} update(s) had no text and were left out`,
    });
  }

  return {
    external_id: incident.id,
    action: "create",
    title: incident.name,
    description: null,
    start,
    end,
    components: mapped,
    updates,
  };
}

export function planStatuspageImport(data: StatuspageData, options: PlanOptions): ImportPlan {
  const skipped: ReportNote[] = [];
  const lossy: ReportNote[] = [];

  const components = planComponents(data, options, skipped, lossy);

  const incidents: PlannedIncident[] = [];
  const maintenances: PlannedMaintenance[] = [];
  for (const row of data.incidents) {
    if (isMaintenance(row)) {
      if (
        row.status !== undefined &&
        !MAINTENANCE_STATUSES.has(row.status) &&
        !options.refs.has(refKey("maintenance", row.id))
      ) {
        skipped.push({
          kind: "maintenance",
          subject: `${row.name} (${row.id})`,
          reason: `unknown maintenance status "${row.status}"`,
        });
        continue;
      }
      const planned = planMaintenance(row, components, options, skipped, lossy);
      if (planned) maintenances.push(planned);
    } else {
      const planned = planIncident(row, components, options, skipped, lossy);
      if (planned) incidents.push(planned);
    }
  }

  return { page: options.page, monitors: components.monitors, incidents, maintenances, skipped, lossy };
}

/** Everything the source carried that Kener has no place for, so the report says it every time. */
export function unportedNotes(data: StatuspageData): ReportNote[] {
  const notes: ReportNote[] = [];
  if (data.subscribersIncluded) {
    notes.push({
      kind: "subscribers",
      subject: `${data.subscribers.length}`,
      reason:
        "not imported. They subscribed to another company's page; adopting the list would mail strangers. Ask them to subscribe in Kener.",
    });
  } else {
    notes.push({
      kind: "subscribers",
      subject: "",
      reason: "not in this export and not imported.",
    });
  }
  return notes;
}

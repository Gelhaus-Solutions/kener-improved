import db from "../db/db.js";
import GC from "../../global-constants.js";
import { GetNowTimestampUTC } from "../tool.js";
import { MAX_DEPTH, type DependencyEdge } from "./rollup.js";

/**
 * J4, the responder's half: what an incident reaches, worked out when it opens
 * rather than by hand mid-outage.
 *
 * - Components: the incident's own, and every component that contains or
 *   depends on one of them through the C3 graph, with the path that gets there.
 * - Pages: which status pages show any of those components, out of how many.
 *   Pages stand in for audiences until per-viewer ACLs (A4) exist, so the basis
 *   is stated as a count, never as a share of customers.
 * - Regions: where the incident's components are failing now, from each probe
 *   region's latest sample.
 */

export interface BlastRadiusComponent {
  monitor_tag: string;
  name: string;
  /** From an incident component up to this one; one tag for an incident component. */
  path: string[];
  /** False when an edge on the path is recorded with propagation NONE, so the status does not follow. */
  propagates: boolean;
}

export interface BlastRadius {
  components: BlastRadiusComponent[];
  pages: {
    affected: Array<{ id: number; page_path: string; page_title: string; monitor_tags: string[] }>;
    total: number;
  };
  regions: Array<{ region_id: number; code: string; name: string; failing: string[] }>;
}

/** How recent a region's sample must be to count as where the incident is now. */
export const REGION_WINDOW_SECONDS = 600;

const FAILING = new Set<string>([GC.DOWN, GC.DEGRADED]);

/**
 * Every component reachable upwards from `roots`: the parents of each, then
 * theirs. Breadth first, so each path is a shortest one; bounded like the rollup.
 */
export function UpstreamOf(
  edges: DependencyEdge[],
  roots: string[],
): Map<string, { path: string[]; propagates: boolean }> {
  const parentsOf = new Map<string, DependencyEdge[]>();
  for (const edge of edges) {
    const list = parentsOf.get(edge.child_monitor_tag) ?? [];
    list.push(edge);
    parentsOf.set(edge.child_monitor_tag, list);
  }

  type Reach = { path: string[]; propagates: boolean };
  const found = new Map<string, Reach>();
  let frontier = new Map<string, Reach>();
  for (const tag of new Set(roots)) frontier.set(tag, { path: [tag], propagates: true });
  for (const [tag, reach] of frontier) found.set(tag, reach);
  for (let depth = 0; depth < MAX_DEPTH && frontier.size > 0; depth++) {
    const next = new Map<string, Reach>();
    for (const [tag, { path, propagates }] of frontier) {
      for (const edge of parentsOf.get(tag) ?? []) {
        const parent = edge.parent_monitor_tag;
        const reach = { path: [...path, parent], propagates: propagates && edge.propagation !== "NONE" };
        const known = found.get(parent);
        // First reach wins, except that a propagating path replaces a recorded-only one found at the same depth.
        if (known && !(next.has(parent) && reach.propagates && !known.propagates)) continue;
        found.set(parent, reach);
        next.set(parent, reach);
      }
    }
    frontier = next;
  }
  return found;
}

export async function GetIncidentBlastRadius(incidentId: number): Promise<BlastRadius | null> {
  const incident = await db.getIncidentById(incidentId);
  if (!incident) return null;

  const roots = (await db.getIncidentMonitorsByIncidentID(incidentId)).map((m) => m.monitor_tag);
  const reached = UpstreamOf(await db.getAllDependencies(), roots);
  const tags = [...reached.keys()];

  const monitors = tags.length > 0 ? await db.getMonitorsByTags(tags) : [];
  const names = new Map(monitors.map((m) => [m.tag, m.name]));
  const components = [...reached.entries()]
    .map(([monitor_tag, { path, propagates }]) => ({
      monitor_tag,
      name: names.get(monitor_tag) ?? monitor_tag,
      path,
      propagates,
    }))
    .sort((a, b) => a.path.length - b.path.length || a.monitor_tag.localeCompare(b.monitor_tag));

  const pages = await db.getAllPages();
  const tagsByPage = new Map<number, Set<string>>();
  for (const tag of tags) {
    for (const row of await db.getPagesByMonitorTag(tag)) {
      const set = tagsByPage.get(row.page_id) ?? new Set<string>();
      set.add(tag);
      tagsByPage.set(row.page_id, set);
    }
  }
  const affected = pages
    .filter((page) => tagsByPage.has(page.id))
    .map((page) => ({
      id: page.id,
      page_path: page.page_path,
      page_title: page.page_title,
      monitor_tags: [...tagsByPage.get(page.id)!].sort(),
    }));

  const since = GetNowTimestampUTC() - REGION_WINDOW_SECONDS;
  const failingByRegion = new Map<number, Set<string>>();
  for (const tag of new Set(roots)) {
    for (const sample of await db.getLatestPerRegion(tag, since)) {
      if (!FAILING.has(String(sample.status))) continue;
      const set = failingByRegion.get(Number(sample.region_id)) ?? new Set<string>();
      set.add(tag);
      failingByRegion.set(Number(sample.region_id), set);
    }
  }
  const catalogue = new Map((await db.getMergeRegions()).map((r) => [r.id, r]));
  const regions = [...failingByRegion.entries()]
    .sort(([a], [b]) => a - b)
    .map(([region_id, failing]) => ({
      region_id,
      code: catalogue.get(region_id)?.code ?? String(region_id),
      name: catalogue.get(region_id)?.name ?? String(region_id),
      failing: [...failing].sort(),
    }));

  return { components, pages: { affected, total: pages.length }, regions };
}

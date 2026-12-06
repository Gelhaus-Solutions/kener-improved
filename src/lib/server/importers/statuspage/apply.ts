import type { ReportNote } from "./types.js";
import {
  SOURCE,
  refKey,
  type ImportPlan,
  type PlannedIncident,
  type PlannedMaintenance,
  type PlannedMonitor,
  type PlannedPage,
  type RefTarget,
} from "./plan.js";

/** What the importer needs from Kener to write; the real one is in `writer.ts`. */
export interface ImportWriter {
  monitorExists(tag: string): Promise<boolean>;
  incidentExists(id: number): Promise<boolean>;
  maintenanceExists(id: number): Promise<boolean>;
  createComponent(monitor: PlannedMonitor): Promise<void>;
  createGroup(monitor: PlannedMonitor, memberTags: string[]): Promise<void>;
  ensurePage(page: PlannedPage): Promise<{ id: number; created: boolean }>;
  /** False when the monitor was already on the page. */
  addToPage(pageId: number, tag: string): Promise<boolean>;
  backfillIncident(incident: PlannedIncident, tags: Map<string, string>): Promise<{ incident_id: number }>;
  createMaintenance(maintenance: PlannedMaintenance, tags: Map<string, string>): Promise<{ maintenance_id: number }>;
}

export interface StoredRef extends RefTarget {
  kind: string;
  external_id: string;
}

/** Where an import remembers what it wrote. */
export interface ImportStore {
  listRefs(): Promise<StoredRef[]>;
  addRef(ref: StoredRef): Promise<void>;
  removeRef(kind: string, externalId: string): Promise<void>;
}

/**
 * The refs whose row still exists.
 *
 * A ref to something an operator since deleted must not make the import skip it
 * for ever, so a stale one is reported separately and treated as absent.
 */
export async function loadLiveRefs(
  store: ImportStore,
  writer: ImportWriter,
): Promise<{ live: Map<string, RefTarget>; stale: StoredRef[] }> {
  const live = new Map<string, RefTarget>();
  const stale: StoredRef[] = [];
  for (const ref of await store.listRefs()) {
    let exists = false;
    if (ref.kind === "component" || ref.kind === "group")
      exists = ref.local_key ? await writer.monitorExists(ref.local_key) : false;
    else if (ref.kind === "incident") exists = ref.local_id !== null && (await writer.incidentExists(ref.local_id));
    else if (ref.kind === "maintenance")
      exists = ref.local_id !== null && (await writer.maintenanceExists(ref.local_id));
    else exists = true;
    if (exists) live.set(refKey(ref.kind, ref.external_id), { local_id: ref.local_id, local_key: ref.local_key });
    else stale.push(ref);
  }
  return { live, stale };
}

export interface ApplyResult {
  created: { components: number; groups: number; incidents: number; maintenances: number; page_links: number };
  page: { id: number; created: boolean } | null;
  failed: ReportNote[];
}

/**
 * Writes the plan. Monitors first, then the page, then what refers to them.
 *
 * One failing row does not stop the others, and each success is remembered at
 * once, so running it again carries on from where it stopped.
 */
export async function applyStatuspagePlan(
  plan: ImportPlan,
  writer: ImportWriter,
  store: ImportStore,
  stale: StoredRef[],
): Promise<ApplyResult> {
  const result: ApplyResult = {
    created: { components: 0, groups: 0, incidents: 0, maintenances: 0, page_links: 0 },
    page: null,
    failed: [],
  };
  const fail = (kind: string, subject: string, error: unknown) =>
    result.failed.push({ kind, subject, reason: error instanceof Error ? error.message : String(error) });

  for (const ref of stale) await store.removeRef(ref.kind, ref.external_id);

  const tags = new Map(plan.monitors.map((m) => [m.external_id, m.tag]));
  const unavailable = new Set<string>();

  for (const monitor of plan.monitors.filter((m) => m.kind === "component")) {
    if (monitor.action === "exists") continue;
    try {
      await writer.createComponent(monitor);
      await store.addRef({
        kind: "component",
        external_id: monitor.external_id,
        local_id: null,
        local_key: monitor.tag,
      });
      result.created.components++;
    } catch (error) {
      unavailable.add(monitor.external_id);
      fail("component", monitor.name, error);
    }
  }

  for (const monitor of plan.monitors.filter((m) => m.kind === "group")) {
    if (monitor.action === "exists") continue;
    const missing = monitor.members.filter((id) => unavailable.has(id));
    if (missing.length > 0) {
      unavailable.add(monitor.external_id);
      fail("group", monitor.name, `${missing.length} member(s) could not be created, so the group was not created`);
      continue;
    }
    try {
      await writer.createGroup(
        monitor,
        monitor.members.map((id) => tags.get(id)!),
      );
      await store.addRef({ kind: "group", external_id: monitor.external_id, local_id: null, local_key: monitor.tag });
      result.created.groups++;
    } catch (error) {
      unavailable.add(monitor.external_id);
      fail("group", monitor.name, error);
    }
  }

  if (plan.page) {
    try {
      result.page = await writer.ensurePage(plan.page);
      for (const monitor of plan.monitors) {
        if (unavailable.has(monitor.external_id)) continue;
        try {
          if (await writer.addToPage(result.page.id, monitor.tag)) result.created.page_links++;
        } catch (error) {
          fail("page", monitor.name, error);
        }
      }
    } catch (error) {
      fail("page", plan.page.path, error);
    }
  }

  for (const incident of plan.incidents) {
    if (incident.action === "exists") continue;
    const blocked = incident.components.filter((c) => unavailable.has(c.external_id));
    if (blocked.length > 0) {
      fail("incident", incident.title, "a component it names could not be created");
      continue;
    }
    try {
      const { incident_id } = await writer.backfillIncident(incident, tags);
      await store.addRef({
        kind: "incident",
        external_id: incident.external_id,
        local_id: incident_id,
        local_key: null,
      });
      result.created.incidents++;
    } catch (error) {
      fail("incident", incident.title, error);
    }
  }

  for (const maintenance of plan.maintenances) {
    if (maintenance.action === "exists") continue;
    if (maintenance.components.some((id) => unavailable.has(id))) {
      fail("maintenance", maintenance.title, "a component it names could not be created");
      continue;
    }
    try {
      const { maintenance_id } = await writer.createMaintenance(maintenance, tags);
      await store.addRef({
        kind: "maintenance",
        external_id: maintenance.external_id,
        local_id: maintenance_id,
        local_key: null,
      });
      result.created.maintenances++;
    } catch (error) {
      fail("maintenance", maintenance.title, error);
    }
  }

  return result;
}

export { SOURCE };

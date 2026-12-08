import db from "$lib/server/db/db.js";

/**
 * The status pages a call writes to (KENER-69), for `ActionDefinition.pageTargets`.
 *
 * `"ALL"` means no page limit can cover the call: something that shows on every
 * page or on none yet, or a reference that cannot be read for certain. An empty
 * list means the call writes to no page.
 */
export type PageTargets = number[] | "ALL";

export function mergeTargets(...parts: PageTargets[]): PageTargets {
  const pages: number[] = [];
  for (const part of parts) {
    if (part === "ALL") return "ALL";
    pages.push(...part);
  }
  return [...new Set(pages)];
}

/**
 * An id from a payload. Strict on purpose: the check and the handler must agree
 * on which row is meant, and `Number([5])` or `Number("0x5")` would not.
 */
function idRef(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value) && Number(value) > 0) return Number(value);
  return null;
}

export function pageRef(value: unknown): PageTargets {
  const id = idRef(value);
  return id === null ? "ALL" : [id];
}

/** The page a custom domain belongs to. */
export async function pageOfDomain(domainId: unknown): Promise<PageTargets> {
  const id = idRef(domainId);
  if (id === null) return "ALL";
  const domain = await db.getPageDomainById(id);
  return domain ? [domain.page_id] : "ALL";
}

// ---------------------------------------------------------------- monitors

/** The members a GROUP monitor computes its status from; null if they cannot be read. */
function groupMembers(monitorType: unknown, typeData: unknown): string[] | null {
  if (monitorType !== "GROUP" || !typeData) return [];
  try {
    const parsed = typeof typeData === "string" ? JSON.parse(typeData) : typeData;
    const members: Array<{ tag?: unknown }> = Array.isArray(parsed?.monitors) ? parsed.monitors : [];
    return members.map((m) => m?.tag).filter((tag): tag is string => typeof tag === "string");
  } catch {
    return null;
  }
}

/** Every monitor whose status is computed from one of `tags`, directly or further up. */
async function monitorsFedBy(tags: string[]): Promise<string[]> {
  const parents = new Map<string, string[]>();
  const feeds = (child: string, parent: string) => parents.set(child, [...(parents.get(child) ?? []), parent]);

  for (const group of await db.getMonitors({ monitor_type: "GROUP" })) {
    for (const member of groupMembers(group.monitor_type, group.type_data) ?? []) feeds(member, group.tag);
  }
  for (const edge of await db.getAllDependencies()) {
    if (edge.propagation !== "NONE") feeds(edge.child_monitor_tag, edge.parent_monitor_tag);
  }

  const seen = new Set(tags);
  const queue = [...tags];
  for (let tag = queue.pop(); tag !== undefined; tag = queue.pop()) {
    const service = (await db.getRegionTargetByChild(tag))?.parent_tag;
    for (const parent of [...(parents.get(tag) ?? []), ...(service ? [service] : [])]) {
      if (seen.has(parent)) continue;
      seen.add(parent);
      queue.push(parent);
    }
  }
  return [...seen].filter((tag) => !tags.includes(tag));
}

const pagesShowing = async (tag: string): Promise<number[]> =>
  (await db.getPagesByMonitorTag(tag)).map((row) => Number(row.page_id));

/**
 * What a caller must cover to change these monitors: every page each one is on,
 * and every page showing a group or service computed from it. A monitor that is
 * on no page belongs to nobody's limit.
 */
export async function pagesOfMonitors(tags: unknown[]): Promise<PageTargets> {
  if (!Array.isArray(tags)) return "ALL";
  const pages: number[] = [];
  for (const tag of tags) {
    if (typeof tag !== "string" || !tag) return "ALL";
    const own = await pagesShowing(tag);
    if (own.length === 0) return "ALL";
    pages.push(...own);
  }
  if (pages.length > 0) {
    for (const parent of await monitorsFedBy(tags as string[])) pages.push(...(await pagesShowing(parent)));
  }
  return [...new Set(pages)];
}

/** A list of `{ monitor_tag }`, or nothing. */
export async function pagesOfMonitorEntries(entries: unknown): Promise<PageTargets> {
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) return "ALL";
  return await pagesOfMonitors(entries.map((entry) => entry?.monitor_tag));
}

export async function pagesOfMonitorId(monitorId: unknown): Promise<PageTargets> {
  const id = idRef(monitorId);
  const monitor = id === null ? undefined : (await db.getMonitors({ id }))[0];
  return monitor ? await pagesOfMonitors([monitor.tag]) : "ALL";
}

/**
 * Saving a monitor. A new one is on no page yet; a renamed one would leave its
 * pages behind. Members added to a group must be the caller's to change too.
 */
export async function pagesOfMonitorSave(data: Record<string, unknown>): Promise<PageTargets> {
  const id = idRef(data.id);
  const stored = id === null ? undefined : (await db.getMonitors({ id }))[0];
  if (!stored || (data.tag !== undefined && data.tag !== stored.tag)) return "ALL";

  const before = groupMembers(stored.monitor_type, stored.type_data) ?? [];
  const after = groupMembers(data.monitor_type ?? stored.monitor_type, data.type_data ?? stored.type_data);
  if (after === null) return "ALL";
  return await pagesOfMonitors([stored.tag, ...after.filter((tag) => !before.includes(tag))]);
}

/** The monitors a rename or delete of this category rewrites. */
export async function pagesOfCategory(name: unknown): Promise<PageTargets> {
  const category = String(name ?? "").trim();
  const monitors = (await db.getMonitors({})).filter((m) => m.category_name === category);
  return await pagesOfMonitors(monitors.map((m) => m.tag));
}

// ---------------------------------------------------------------- incidents and maintenances

interface RecordOptions {
  /** For a call that attaches the first monitor. */
  mayBeEmpty?: boolean;
}

/** A global one shows on every page; one with no monitor has no owner. */
async function pagesOfRecord(isGlobal: unknown, tags: string[], options: RecordOptions): Promise<PageTargets> {
  if (isGlobal !== "NO") return "ALL";
  if (tags.length === 0) return options.mayBeEmpty ? [] : "ALL";
  return await pagesOfMonitors(tags);
}

export async function pagesOfIncident(incidentId: unknown, options: RecordOptions = {}): Promise<PageTargets> {
  const id = idRef(incidentId);
  const incident = id === null ? undefined : await db.getIncidentById(id);
  if (!incident) return "ALL";
  const monitors = await db.getIncidentMonitorsByIncidentID(incident.id);
  return await pagesOfRecord(
    incident.is_global,
    monitors.map((m) => m.monitor_tag),
    options,
  );
}

export async function pagesOfMaintenance(maintenanceId: unknown, options: RecordOptions = {}): Promise<PageTargets> {
  const id = idRef(maintenanceId);
  const maintenance = id === null ? undefined : await db.getMaintenanceById(id);
  if (!maintenance) return "ALL";
  const monitors = await db.getMaintenanceMonitors(maintenance.id);
  return await pagesOfRecord(
    maintenance.is_global,
    monitors.map((m) => m.monitor_tag),
    options,
  );
}

export async function pagesOfMaintenanceEvent(eventId: unknown): Promise<PageTargets> {
  const id = idRef(eventId);
  const event = id === null ? undefined : await db.getMaintenanceEventById(id);
  return event ? await pagesOfMaintenance(event.maintenance_id) : "ALL";
}

// ---------------------------------------------------------------- alerts

/** A burn-rate config watches an SLO target rather than monitors. */
export async function pagesOfAlertConfig(configId: unknown): Promise<PageTargets> {
  const id = idRef(configId);
  const config = id === null ? undefined : await db.getMonitorAlertConfigById(id);
  if (!config || config.alert_for === "SLO_BURN_RATE") return "ALL";
  const tags = await db.getAlertConfigMonitorTags(config.id);
  return tags.length > 0 ? await pagesOfMonitors(tags) : "ALL";
}

/** A raised alert. */
export async function pagesOfAlert(alertId: unknown): Promise<PageTargets> {
  const id = idRef(alertId);
  const alert = id === null ? undefined : await db.getMonitorAlertV2ById(id);
  if (!alert) return "ALL";
  return alert.monitor_tag ? await pagesOfMonitors([alert.monitor_tag]) : await pagesOfAlertConfig(alert.config_id);
}

// ---------------------------------------------------------------- SLO targets

export async function pagesOfSlaScope(scopeType: string, scopeRef: string): Promise<PageTargets> {
  if (scopeType === "PAGE") return pageRef(scopeRef);
  if (scopeType === "MONITOR") return await pagesOfMonitors([scopeRef]);
  const monitors = await db.getMonitors({ category_name: scopeRef });
  return await pagesOfMonitors(monitors.map((m) => m.tag));
}

/** What a stored SLO target is about. A missing one is about nothing. */
export async function pagesOfSlaTarget(targetId: unknown): Promise<PageTargets> {
  const id = Number(targetId);
  if (!Number.isFinite(id) || id <= 0) return [];
  const target = await db.getSlaTargetById(id);
  return target ? await pagesOfSlaScope(target.scope_type, target.scope_ref) : [];
}

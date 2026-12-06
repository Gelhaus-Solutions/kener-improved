import type {
  ReportNote,
  StatuspageComponent,
  StatuspageData,
  StatuspageIncident,
  StatuspageSubscriber,
} from "./types.js";

/** The input is not something this importer can read at all. */
export class ImportInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportInputError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asList(value: unknown, key: string): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ImportInputError(`"${key}" must be a list`);
  return value;
}

function idOf(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/**
 * Reads an export file or an API result into one `StatuspageData`.
 *
 * Accepts the lists under the names Statuspage's endpoints use: `components`,
 * `component_groups` (or `component-groups`), `incidents`, `scheduled_maintenances`
 * (or `maintenances`) and `subscribers`. A row without an id or a name cannot be
 * tracked or shown, so it is dropped and said so, never imported half.
 */
export function normaliseStatuspage(input: unknown): { data: StatuspageData; notes: ReportNote[] } {
  if (!isRecord(input)) throw new ImportInputError("The export must be a JSON object");

  const notes: ReportNote[] = [];
  const drop = (kind: string, row: unknown, reason: string) => {
    const label = isRecord(row) ? (idOf(row.id) ?? String(row.name ?? "")) : "";
    notes.push({ kind, subject: label, reason });
  };

  const rawComponents = asList(input.components, "components");
  const rawGroups = asList(input.component_groups ?? input["component-groups"], "component_groups");
  const rawIncidents = asList(input.incidents, "incidents");
  const rawMaintenances = asList(input.scheduled_maintenances ?? input.maintenances, "scheduled_maintenances");
  if (rawComponents.length + rawGroups.length + rawIncidents.length + rawMaintenances.length === 0) {
    throw new ImportInputError(
      "Nothing to import: the export has no components, component_groups, incidents or scheduled_maintenances",
    );
  }

  const components: StatuspageComponent[] = [];
  const seenComponents = new Set<string>();
  const addComponent = (row: unknown, asGroup: boolean) => {
    if (!isRecord(row)) return drop("component", row, "not an object");
    const id = idOf(row.id);
    const name = typeof row.name === "string" ? row.name.trim() : "";
    if (!id || !name) return drop(asGroup ? "group" : "component", row, "needs an id and a name");
    if (seenComponents.has(id)) return;
    seenComponents.add(id);
    components.push({
      id,
      name,
      description: typeof row.description === "string" && row.description.trim() ? row.description.trim() : null,
      group: asGroup || row.group === true,
      group_id: idOf(row.group_id),
      position: typeof row.position === "number" ? row.position : undefined,
      status: typeof row.status === "string" ? row.status : undefined,
      showcase: typeof row.showcase === "boolean" ? row.showcase : undefined,
      only_show_if_degraded: row.only_show_if_degraded === true,
      start_date: typeof row.start_date === "string" ? row.start_date : null,
      components: Array.isArray(row.components)
        ? row.components.map((c) => idOf(isRecord(c) ? c.id : c)).filter((c): c is string => c !== null)
        : undefined,
    });
  };
  for (const row of rawComponents) addComponent(row, false);
  for (const row of rawGroups) addComponent(row, true);

  const incidents: StatuspageIncident[] = [];
  const seenIncidents = new Set<string>();
  const addIncident = (row: unknown) => {
    if (!isRecord(row)) return drop("incident", row, "not an object");
    const id = idOf(row.id);
    const name = typeof row.name === "string" ? row.name.trim() : "";
    if (!id || !name) return drop("incident", row, "needs an id and a name");
    if (seenIncidents.has(id)) return;
    seenIncidents.add(id);
    incidents.push({
      id,
      name,
      status: typeof row.status === "string" ? row.status : undefined,
      impact: typeof row.impact === "string" ? row.impact : undefined,
      created_at: typeof row.created_at === "string" ? row.created_at : undefined,
      started_at: typeof row.started_at === "string" ? row.started_at : null,
      resolved_at: typeof row.resolved_at === "string" ? row.resolved_at : null,
      scheduled_for: typeof row.scheduled_for === "string" ? row.scheduled_for : null,
      scheduled_until: typeof row.scheduled_until === "string" ? row.scheduled_until : null,
      postmortem_body:
        typeof row.postmortem_body === "string" && row.postmortem_body.trim() ? row.postmortem_body : null,
      incident_updates: Array.isArray(row.incident_updates)
        ? row.incident_updates.filter(isRecord).map((u) => ({
            id: idOf(u.id) ?? undefined,
            status: typeof u.status === "string" ? u.status : undefined,
            body: typeof u.body === "string" ? u.body : null,
            created_at: typeof u.created_at === "string" ? u.created_at : undefined,
            display_at: typeof u.display_at === "string" ? u.display_at : undefined,
            affected_components: Array.isArray(u.affected_components)
              ? u.affected_components.filter(isRecord).map((a) => ({
                  code: idOf(a.code) ?? undefined,
                  name: typeof a.name === "string" ? a.name : undefined,
                  old_status: typeof a.old_status === "string" ? a.old_status : undefined,
                  new_status: typeof a.new_status === "string" ? a.new_status : undefined,
                }))
              : null,
          }))
        : [],
      components: Array.isArray(row.components)
        ? row.components
            .filter(isRecord)
            .map((c) => ({
              id: idOf(c.id) ?? "",
              name: typeof c.name === "string" ? c.name : undefined,
              status: typeof c.status === "string" ? c.status : undefined,
            }))
            .filter((c) => c.id !== "")
        : [],
    });
  };
  for (const row of rawIncidents) addIncident(row);
  for (const row of rawMaintenances) addIncident(row);

  const subscribersIncluded = input.subscribers !== undefined && input.subscribers !== null;
  const subscribers: StatuspageSubscriber[] = asList(input.subscribers, "subscribers")
    .filter(isRecord)
    .map((s) => ({
      id: idOf(s.id) ?? undefined,
      email: typeof s.email === "string" ? s.email : null,
      endpoint: typeof s.endpoint === "string" ? s.endpoint : null,
      mode: typeof s.mode === "string" ? s.mode : undefined,
    }));

  const page = isRecord(input.page)
    ? {
        id: idOf(input.page.id) ?? undefined,
        name: typeof input.page.name === "string" ? input.page.name : undefined,
        subdomain: typeof input.page.subdomain === "string" ? input.page.subdomain : undefined,
        url: typeof input.page.url === "string" ? input.page.url : undefined,
      }
    : null;

  return { data: { page, components, incidents, subscribers, subscribersIncluded }, notes };
}

import db from "../db/db.js";
import { emit } from "../events/emit.js";
import { currentOrgId } from "../events/eventContext.js";
import {
  INCIDENT_LINK_KINDS,
  type IncidentLinkInput,
  type IncidentLinkKind,
  type IncidentLinkRecord,
} from "../types/incidentLink.js";

/**
 * KENER-79 (C8). Related links on an incident.
 *
 * Every change emits `incident.updated` with the incident's links before and
 * after, so the audit log and webhooks see it. Subscribers are not mailed:
 * their consumer does not listen to `incident.updated`.
 */

export const MAX_LABEL_LENGTH = 255;
export const MAX_URL_LENGTH = 2048;

export class IncidentLinkError extends Error {
  constructor(
    public status: 400 | 404,
    message: string,
  ) {
    super(message);
  }
}

/** The fields a reader sees. `is_public` as a boolean. */
export interface IncidentLink {
  id: number;
  incident_id: number;
  label: string;
  url: string;
  kind: IncidentLinkKind;
  is_public: boolean;
}

export function toIncidentLink(row: IncidentLinkRecord): IncidentLink {
  return {
    id: row.id,
    incident_id: row.incident_id,
    label: row.label,
    url: row.url,
    kind: row.kind,
    is_public: row.is_public === "YES",
  };
}

type Writable = Pick<IncidentLinkRecord, "label" | "url" | "kind" | "is_public">;

/** Validates an input over `base`: a new link has none, an edit starts from the stored row. */
export function parseIncidentLinkInput(input: IncidentLinkInput, base?: Writable): Writable {
  const label = input.label === undefined ? base?.label : input.label;
  if (typeof label !== "string" || label.trim() === "") throw new IncidentLinkError(400, "label is required");
  if (label.trim().length > MAX_LABEL_LENGTH) {
    throw new IncidentLinkError(400, `label must be at most ${MAX_LABEL_LENGTH} characters`);
  }

  const url = input.url === undefined ? base?.url : input.url;
  if (typeof url !== "string" || url.trim() === "") throw new IncidentLinkError(400, "url is required");
  if (url.trim().length > MAX_URL_LENGTH) {
    throw new IncidentLinkError(400, `url must be at most ${MAX_URL_LENGTH} characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new IncidentLinkError(400, "url must be an absolute http or https URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new IncidentLinkError(400, "url must be an absolute http or https URL");
  }

  const kind = input.kind === undefined ? (base?.kind ?? "OTHER") : input.kind;
  if (typeof kind !== "string" || !(INCIDENT_LINK_KINDS as readonly string[]).includes(kind)) {
    throw new IncidentLinkError(400, `kind must be one of: ${INCIDENT_LINK_KINDS.join(", ")}`);
  }

  let isPublic = base?.is_public ?? "NO";
  if (input.is_public !== undefined) {
    if (typeof input.is_public !== "boolean") throw new IncidentLinkError(400, "is_public must be a boolean");
    isPublic = input.is_public ? "YES" : "NO";
  }

  return { label: label.trim(), url: url.trim(), kind: kind as IncidentLinkKind, is_public: isPublic };
}

async function incidentOf(incidentId: number) {
  const incident = Number.isInteger(incidentId) ? await db.getIncidentById(incidentId) : undefined;
  if (!incident) throw new IncidentLinkError(404, `Incident with id '${incidentId}' not found`);
  return incident;
}

async function linkOf(incidentId: number, linkId: number): Promise<IncidentLinkRecord> {
  const link = Number.isInteger(linkId) ? await db.getIncidentLinkById(linkId) : undefined;
  if (!link || link.incident_id !== incidentId) {
    throw new IncidentLinkError(404, `Link with id '${linkId}' not found for this incident`);
  }
  return link;
}

export async function GetIncidentLinks(incidentId: number, publicOnly = false): Promise<IncidentLink[]> {
  await incidentOf(incidentId);
  return (await db.getIncidentLinks(incidentId, publicOnly)).map(toIncidentLink);
}

/** Public links per incident, for the status page. */
export async function GetPublicIncidentLinksFor(incidentIds: number[]): Promise<Map<number, IncidentLink[]>> {
  const out = new Map<number, IncidentLink[]>();
  for (const row of await db.getPublicIncidentLinksFor(incidentIds)) {
    const list = out.get(row.incident_id) ?? [];
    list.push(toIncidentLink(row));
    out.set(row.incident_id, list);
  }
  return out;
}

/** Runs `change` and emits `incident.updated` with the links before and after it, in one transaction. */
async function withLinksEvent<T>(incidentId: number, change: () => Promise<T>): Promise<T> {
  const incident = await incidentOf(incidentId);
  return await db.withTransaction(async () => {
    const before = (await db.getIncidentLinks(incidentId)).map(toIncidentLink);
    const result = await change();
    const after = (await db.getIncidentLinks(incidentId)).map(toIncidentLink);
    await emit({
      org_id: currentOrgId(),
      type: "incident.updated",
      aggregate_id: incidentId,
      payload: { incident_id: incidentId, title: incident.title, state: incident.state, status: incident.status },
      diff: { before: { links: before }, after: { links: after } },
      suppress: incident.suppress_notifications === "YES",
    });
    return result;
  });
}

export async function AddIncidentLink(incidentId: number, input: IncidentLinkInput): Promise<IncidentLink> {
  const data = parseIncidentLinkInput(input);
  return toIncidentLink(await withLinksEvent(incidentId, () => db.insertIncidentLink(incidentId, data)));
}

export async function UpdateIncidentLink(
  incidentId: number,
  linkId: number,
  input: IncidentLinkInput,
): Promise<IncidentLink> {
  await incidentOf(incidentId);
  const data = parseIncidentLinkInput(input, await linkOf(incidentId, linkId));
  await withLinksEvent(incidentId, () => db.updateIncidentLink(linkId, data));
  return toIncidentLink((await db.getIncidentLinkById(linkId))!);
}

export async function DeleteIncidentLink(incidentId: number, linkId: number): Promise<{ success: boolean }> {
  await incidentOf(incidentId);
  await linkOf(incidentId, linkId);
  await withLinksEvent(incidentId, () => db.deleteIncidentLink(linkId));
  return { success: true };
}

import db from "../db/db.js";
import { currentOrgId } from "../events/eventContext.js";
import { GetNowTimestampUTC } from "../tool.js";

/**
 * KENER-80 (C9). A commander and a comms lead per incident, and the handoff log
 * that falls out of keeping every assignment.
 */
export const INCIDENT_ROLES = ["COMMANDER", "COMMS"] as const;
export type IncidentRole = (typeof INCIDENT_ROLES)[number];

export function IsIncidentRole(value: unknown): value is IncidentRole {
  return typeof value === "string" && (INCIDENT_ROLES as readonly string[]).includes(value);
}

export interface IncidentRoleHolder {
  user_id: number;
  name: string | null;
  assigned_at: number;
}

export interface IncidentRoles {
  current: Record<IncidentRole, IncidentRoleHolder | null>;
  /** Every assignment, oldest first; a null user handed the role back. */
  log: Array<{
    role: string;
    user_id: number | null;
    name: string | null;
    assigned_at: number;
    assigned_by_user_id: number | null;
    note: string | null;
  }>;
}

export class IncidentRoleError extends Error {
  constructor(
    readonly status: 400 | 404,
    message: string,
  ) {
    super(message);
  }
}

export async function GetIncidentRoles(incidentId: number): Promise<IncidentRoles | null> {
  if (!(await db.getIncidentById(incidentId))) return null;
  const rows = await db.getIncidentRoleLog(incidentId);
  const names = new Map<number, string | null>();
  for (const id of new Set(rows.map((r) => r.user_id).filter((id): id is number => id !== null))) {
    names.set(id, (await db.getUserById(id))?.name ?? null);
  }
  const current = Object.fromEntries(INCIDENT_ROLES.map((role) => [role, null])) as IncidentRoles["current"];
  for (const row of rows) {
    if (!IsIncidentRole(row.role)) continue;
    current[row.role] =
      row.user_id === null
        ? null
        : { user_id: row.user_id, name: names.get(row.user_id) ?? null, assigned_at: row.assigned_at };
  }
  return {
    current,
    log: rows.map((row) => ({
      role: row.role,
      user_id: row.user_id,
      name: row.user_id === null ? null : (names.get(row.user_id) ?? null),
      assigned_at: row.assigned_at,
      assigned_by_user_id: row.assigned_by_user_id,
      note: row.note,
    })),
  };
}

/** Hands `role` to `userId`, a member of the incident's org, or back to nobody with null. */
export async function AssignIncidentRole(input: {
  incidentId: number;
  role: string;
  userId: number | null;
  assignedBy: number | null;
  note?: string | null;
}): Promise<IncidentRoles> {
  if (!IsIncidentRole(input.role)) {
    throw new IncidentRoleError(400, `role must be one of ${INCIDENT_ROLES.join(", ")}`);
  }
  if (!(await db.getIncidentById(input.incidentId))) throw new IncidentRoleError(404, "Incident not found");
  if (input.userId !== null && !(await db.isOrgMember(currentOrgId(), input.userId))) {
    throw new IncidentRoleError(400, "That user is not a member of this organisation");
  }
  const note = input.note?.trim() || null;
  await db.insertIncidentRole({
    incident_id: input.incidentId,
    role: input.role,
    user_id: input.userId,
    assigned_at: GetNowTimestampUTC(),
    assigned_by_user_id: input.assignedBy,
    note: note === null ? null : note.slice(0, 2000),
  });
  return (await GetIncidentRoles(input.incidentId))!;
}

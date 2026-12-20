import { BaseRepository } from "./base.js";

export interface IncidentRoleRecord {
  id: number;
  org_id: number;
  incident_id: number;
  role: string;
  user_id: number | null;
  assigned_at: number;
  assigned_by_user_id: number | null;
  note: string | null;
}

/** KENER-80. Incident role assignments, append-only; scoped to the current org. */
export class IncidentRolesRepository extends BaseRepository {
  async insertIncidentRole(row: Omit<IncidentRoleRecord, "id" | "org_id">): Promise<void> {
    await this.table("incident_roles").insert(row);
  }

  /** Oldest first: the handoff log, whose last row per role is the current holder. */
  async getIncidentRoleLog(incidentId: number): Promise<IncidentRoleRecord[]> {
    return (await this.table("incident_roles")
      .where("incident_id", incidentId)
      .orderBy("id", "asc")) as IncidentRoleRecord[];
  }
}

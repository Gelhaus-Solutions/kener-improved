import { BaseRepository } from "./base.js";
import { supportsInsertReturning } from "../capabilities.js";
import type { IncidentLinkRecord } from "../../types/incidentLink.js";

type WritableLink = Pick<IncidentLinkRecord, "label" | "url" | "kind" | "is_public">;

/**
 * KENER-79 (C8). Related links on an incident.
 *
 * Columns are listed explicitly on the insert and the update, as in
 * `postmortems.ts`: a spread would let `id` and `org_id` ride along.
 */
export class IncidentLinksRepository extends BaseRepository {
  async getIncidentLinks(incidentId: number, publicOnly = false): Promise<IncidentLinkRecord[]> {
    let query = this.table("incident_links").where("incident_id", incidentId);
    if (publicOnly) query = query.where("is_public", "YES");
    return await query.orderBy("id", "asc").select("*");
  }

  /** Public links for a set of incidents. One query, for the page render. */
  async getPublicIncidentLinksFor(incidentIds: number[]): Promise<IncidentLinkRecord[]> {
    if (incidentIds.length === 0) return [];
    return await this.table("incident_links")
      .whereIn("incident_id", incidentIds)
      .where("is_public", "YES")
      .orderBy("id", "asc")
      .select("*");
  }

  async getIncidentLinkById(id: number): Promise<IncidentLinkRecord | undefined> {
    return await this.table("incident_links").where("id", id).first();
  }

  async insertIncidentLink(incidentId: number, data: WritableLink): Promise<IncidentLinkRecord> {
    const insertData = {
      incident_id: incidentId,
      label: data.label,
      url: data.url,
      kind: data.kind,
      is_public: data.is_public,
      created_at: this.knexUnscoped.fn.now(),
      updated_at: this.knexUnscoped.fn.now(),
    };
    if (supportsInsertReturning()) {
      const [row] = await this.table("incident_links").insert(insertData).returning("*");
      return row;
    }
    const result = await this.table("incident_links").insert(insertData);
    const id = (result as unknown as number[])[0];
    return (await this.getIncidentLinkById(id))!;
  }

  async updateIncidentLink(id: number, data: WritableLink): Promise<number> {
    return await this.table("incident_links").where("id", id).update({
      label: data.label,
      url: data.url,
      kind: data.kind,
      is_public: data.is_public,
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  async deleteIncidentLink(id: number): Promise<number> {
    return await this.table("incident_links").where("id", id).delete();
  }
}

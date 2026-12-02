import { BaseRepository } from "./base.js";
import { supportsInsertReturning } from "../capabilities.js";
import type { ParsedUpstreamIncident, UpstreamIncidentRecord, UpstreamProviderRecord } from "../../types/upstream.js";

type WritableProvider = Pick<UpstreamProviderRecord, "name" | "kind" | "feed_url" | "is_active">;
type PollState = Pick<UpstreamProviderRecord, "last_polled_at" | "last_error" | "etag" | "last_modified">;

/** KENER-73 (B8). Upstream status feeds and the incidents they report. Columns listed explicitly. */
export class UpstreamRepository extends BaseRepository {
  async getUpstreamProviders(): Promise<UpstreamProviderRecord[]> {
    return await this.table("upstream_providers").orderBy("name", "asc").select("*");
  }

  async getUpstreamProviderById(id: number): Promise<UpstreamProviderRecord | undefined> {
    return await this.table("upstream_providers").where("id", id).first();
  }

  async insertUpstreamProvider(data: WritableProvider): Promise<UpstreamProviderRecord> {
    const insertData = {
      name: data.name,
      kind: data.kind,
      feed_url: data.feed_url,
      is_active: data.is_active,
      created_at: this.knexUnscoped.fn.now(),
      updated_at: this.knexUnscoped.fn.now(),
    };
    if (supportsInsertReturning()) {
      const [row] = await this.table("upstream_providers").insert(insertData).returning("*");
      return row;
    }
    const result = await this.table("upstream_providers").insert(insertData);
    return (await this.getUpstreamProviderById((result as unknown as number[])[0]))!;
  }

  /** A changed feed forgets its cache validators, which belonged to the old one. */
  async updateUpstreamProvider(id: number, data: WritableProvider, feedChanged: boolean): Promise<number> {
    return await this.table("upstream_providers")
      .where("id", id)
      .update({
        name: data.name,
        kind: data.kind,
        feed_url: data.feed_url,
        is_active: data.is_active,
        ...(feedChanged ? { etag: null, last_modified: null, last_error: null } : {}),
        updated_at: this.knexUnscoped.fn.now(),
      });
  }

  async setUpstreamProviderPollState(id: number, state: PollState): Promise<number> {
    return await this.table("upstream_providers").where("id", id).update({
      last_polled_at: state.last_polled_at,
      last_error: state.last_error,
      etag: state.etag,
      last_modified: state.last_modified,
    });
  }

  async deleteUpstreamProvider(id: number): Promise<number> {
    return await this.table("upstream_providers").where("id", id).delete();
  }

  async getUpstreamIncidents(providerId: number): Promise<UpstreamIncidentRecord[]> {
    return await this.table("upstream_incidents")
      .where("provider_id", providerId)
      .orderBy("started_at", "desc")
      .select("*");
  }

  /** Incidents of any provider that were open at some point in [from, to]. */
  async getUpstreamIncidentsOverlapping(from: number, to: number): Promise<UpstreamIncidentRecord[]> {
    return await this.table("upstream_incidents")
      .where("started_at", "<=", to)
      .where((w) => w.whereNull("resolved_at").orWhere("resolved_at", ">=", from))
      .orderBy("started_at", "asc")
      .select("*");
  }

  async getUpstreamIncidentByExternalId(
    providerId: number,
    externalId: string,
  ): Promise<UpstreamIncidentRecord | undefined> {
    return await this.table("upstream_incidents").where({ provider_id: providerId, external_id: externalId }).first();
  }

  async getUpstreamIncidentById(id: number): Promise<UpstreamIncidentRecord | undefined> {
    return await this.table("upstream_incidents").where("id", id).first();
  }

  async insertUpstreamIncident(providerId: number, data: ParsedUpstreamIncident): Promise<UpstreamIncidentRecord> {
    const insertData = {
      provider_id: providerId,
      external_id: data.external_id,
      name: data.name,
      status: data.status,
      impact: data.impact,
      shortlink: data.shortlink,
      started_at: data.started_at,
      resolved_at: data.resolved_at,
      created_at: this.knexUnscoped.fn.now(),
      updated_at: this.knexUnscoped.fn.now(),
    };
    if (supportsInsertReturning()) {
      const [row] = await this.table("upstream_incidents").insert(insertData).returning("*");
      return row;
    }
    const result = await this.table("upstream_incidents").insert(insertData);
    return (await this.getUpstreamIncidentById((result as unknown as number[])[0]))!;
  }

  async updateUpstreamIncident(id: number, data: ParsedUpstreamIncident): Promise<number> {
    return await this.table("upstream_incidents").where("id", id).update({
      name: data.name,
      status: data.status,
      impact: data.impact,
      shortlink: data.shortlink,
      started_at: data.started_at,
      resolved_at: data.resolved_at,
      updated_at: this.knexUnscoped.fn.now(),
    });
  }
}

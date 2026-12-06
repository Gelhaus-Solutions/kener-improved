import { BaseRepository, type CountResult } from "./base.js";
import { runAcrossOrgs } from "../orgContext.js";

/**
 * KENER-166. SCIM provisioning: the org's token, the members its identity
 * provider manages, and that provider's groups.
 *
 * **One method reads across orgs**, `findScimTokenByHash`, for the reason
 * `findEndpointByTokenHash` does: the token is what decides the org, so it
 * cannot be looked up inside one. Everything else runs in the token's org.
 */

export interface ScimTokenRecord {
  id: number;
  org_id: number;
  token_hash: string;
  token_hint: string;
  created_by: number | null;
  last_used_at: number | null;
  created_at: number;
}

export type ScimTokenPublic = Omit<ScimTokenRecord, "token_hash">;

export interface ScimUserLinkRecord {
  org_id: number;
  user_id: number;
  user_name: string;
  user_name_key: string;
  external_id: string;
  created_at: number;
  updated_at: number;
}

/** A managed member as the SCIM API shows them: the link plus the account and membership it points at. */
export interface ScimUserRow {
  user_id: number;
  user_name: string;
  external_id: string;
  created_at: number;
  updated_at: number;
  email: string;
  name: string;
  user_active: boolean | number;
  member_active: boolean | number;
}

export interface ScimGroupRecord {
  id: number;
  org_id: number;
  display_name: string;
  external_id: string | null;
  created_at: number;
  updated_at: number;
}

/** What a user listing may be filtered on: one attribute, compared for equality. */
export type ScimUserFilter = { userNameKey: string } | { externalId: string } | { email: string } | null;

export class ScimRepository extends BaseRepository {
  // ============ Token ============

  async findScimTokenByHash(hash: string): Promise<ScimTokenRecord | undefined> {
    return await runAcrossOrgs(() => this.table("scim_tokens").where("token_hash", hash).first());
  }

  async getScimToken(): Promise<ScimTokenPublic | undefined> {
    return await this.table("scim_tokens")
      .select("id", "org_id", "token_hint", "created_by", "last_used_at", "created_at")
      .first();
  }

  /** Replaces the org's token, so the previous one stops working in the same write. */
  async replaceScimToken(row: {
    token_hash: string;
    token_hint: string;
    created_by: number | null;
    created_at: number;
  }) {
    await this.table("scim_tokens").delete();
    await this.table("scim_tokens").insert(row);
  }

  async deleteScimToken(): Promise<number> {
    return await this.table("scim_tokens").delete();
  }

  /** At most once per stale window, like `touchApiKey`. */
  async touchScimToken(id: number, now: number, staleBefore: number): Promise<void> {
    await this.table("scim_tokens")
      .where("id", id)
      .andWhere((b) => b.whereNull("last_used_at").orWhere("last_used_at", "<", staleBefore))
      .update({ last_used_at: now });
  }

  // ============ Users ============

  async getScimUserLink(userId: number): Promise<ScimUserLinkRecord | undefined> {
    return await this.table("scim_users").where("user_id", userId).first();
  }

  async getScimUserLinkByUserName(userNameKey: string): Promise<ScimUserLinkRecord | undefined> {
    return await this.table("scim_users").where("user_name_key", userNameKey).first();
  }

  async getScimUserLinkByExternalId(externalId: string): Promise<ScimUserLinkRecord | undefined> {
    return await this.table("scim_users").where("external_id", externalId).first();
  }

  async insertScimUserLink(row: Omit<ScimUserLinkRecord, "org_id">): Promise<void> {
    await this.table("scim_users").insert(row);
  }

  async updateScimUserLink(
    userId: number,
    patch: Partial<Pick<ScimUserLinkRecord, "user_name" | "user_name_key" | "external_id" | "updated_at">>,
  ): Promise<number> {
    return await this.table("scim_users").where("user_id", userId).update(patch);
  }

  async deleteScimUserLink(userId: number): Promise<number> {
    return await this.table("scim_users").where("user_id", userId).delete();
  }

  private scimUsersQuery(filter: ScimUserFilter) {
    const query = this.table("scim_users as su")
      .join("users as u", "u.id", "su.user_id")
      .join("org_members as om", function () {
        this.on("om.user_id", "su.user_id").andOn("om.org_id", "su.org_id");
      });
    if (filter && "userNameKey" in filter) query.where("su.user_name_key", filter.userNameKey);
    if (filter && "externalId" in filter) query.where("su.external_id", filter.externalId);
    if (filter && "email" in filter) query.whereRaw("LOWER(u.email) = ?", [filter.email.trim().toLowerCase()]);
    return query;
  }

  async getScimUser(userId: number): Promise<ScimUserRow | undefined> {
    return await this.scimUsersQuery(null)
      .where("su.user_id", userId)
      .first(...SCIM_USER_COLUMNS);
  }

  async listScimUsers(filter: ScimUserFilter, offset: number, limit: number): Promise<ScimUserRow[]> {
    return await this.scimUsersQuery(filter)
      .select(...SCIM_USER_COLUMNS)
      .orderBy("su.user_id", "asc")
      .offset(offset)
      .limit(limit);
  }

  async countScimUsers(filter: ScimUserFilter): Promise<number> {
    const row = await this.scimUsersQuery(filter).count("* as count").first<CountResult>();
    return Number(row?.count ?? 0);
  }

  // ============ Groups ============

  async getScimGroup(id: number): Promise<ScimGroupRecord | undefined> {
    return await this.table("scim_groups").where("id", id).first();
  }

  async getScimGroupByName(displayName: string): Promise<ScimGroupRecord | undefined> {
    return await this.table("scim_groups").where("display_name", displayName).first();
  }

  async listScimGroups(displayName: string | null, offset: number, limit: number): Promise<ScimGroupRecord[]> {
    const query = this.table("scim_groups").orderBy("id", "asc").offset(offset).limit(limit);
    if (displayName !== null) query.where("display_name", displayName);
    return await query;
  }

  async countScimGroups(displayName: string | null): Promise<number> {
    const query = this.table("scim_groups").count("* as count");
    if (displayName !== null) query.where("display_name", displayName);
    const row = await query.first<CountResult>();
    return Number(row?.count ?? 0);
  }

  async insertScimGroup(row: Omit<ScimGroupRecord, "id" | "org_id">): Promise<number> {
    const inserted = await this.table("scim_groups").insert(row).returning("id");
    const first = inserted[0] as number | { id: number };
    return typeof first === "object" ? Number(first.id) : Number(first);
  }

  async updateScimGroup(
    id: number,
    patch: Partial<Pick<ScimGroupRecord, "display_name" | "external_id" | "updated_at">>,
  ): Promise<number> {
    return await this.table("scim_groups").where("id", id).update(patch);
  }

  /** Members first: SQLite enforces the cascade only with foreign keys switched on. */
  async deleteScimGroup(id: number): Promise<number> {
    await this.table("scim_group_members").where("group_id", id).delete();
    return await this.table("scim_groups").where("id", id).delete();
  }

  async getScimGroupMemberIds(groupIds: number[]): Promise<Array<{ group_id: number; user_id: number }>> {
    if (groupIds.length === 0) return [];
    const rows = await this.table("scim_group_members").whereIn("group_id", groupIds).select("group_id", "user_id");
    return rows.map((r: { group_id: number; user_id: number }) => ({
      group_id: Number(r.group_id),
      user_id: Number(r.user_id),
    }));
  }

  async addScimGroupMembers(groupId: number, userIds: number[]): Promise<void> {
    if (userIds.length === 0) return;
    await this.table("scim_group_members")
      .insert(userIds.map((userId) => ({ group_id: groupId, user_id: userId })))
      .onConflict(["group_id", "user_id"])
      .ignore();
  }

  async removeScimGroupMembers(groupId: number, userIds: number[]): Promise<void> {
    if (userIds.length === 0) return;
    await this.table("scim_group_members").where("group_id", groupId).whereIn("user_id", userIds).delete();
  }

  async getScimGroupNamesForUser(userId: number): Promise<string[]> {
    const rows = await this.table("scim_group_members as gm")
      .join("scim_groups as g", "g.id", "gm.group_id")
      .where("gm.user_id", userId)
      .select("g.display_name");
    return rows.map((r: { display_name: string }) => r.display_name);
  }

  async removeUserFromAllScimGroups(userId: number): Promise<number> {
    return await this.table("scim_group_members").where("user_id", userId).delete();
  }
}

const SCIM_USER_COLUMNS = [
  "su.user_id",
  "su.user_name",
  "su.external_id",
  "su.created_at",
  "su.updated_at",
  "u.email",
  "u.name",
  "u.is_active as user_active",
  "om.is_active as member_active",
] as const;

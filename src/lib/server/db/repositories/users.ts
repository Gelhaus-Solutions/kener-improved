import type { Knex as KnexType } from "knex";
import { BaseRepository, type CountResult } from "./base.js";
import { currentOrgIdOrDefault, requireOrgId } from "../orgContext.js";
import type {
  UserRecordInsert,
  UserRecordPublic,
  ApiKeyRecord,
  ApiKeyRecordInsert,
  ApiKeyRecordPublic,
  RoleRecord,
  RolePermissionRecord,
  UserRoleRecord,
  OidcGroupRoleMappingRecord,
  OidcGroupRoleMappingInsert,
} from "../../types/db.js";
import { GetDbType } from "../../tool.js";

/**
 * Repository for users, API keys operations
 */
export class UsersRepository extends BaseRepository {
  // ============ Users ============

  async getUsersCount(): Promise<CountResult | undefined> {
    return await this.table("users").count("* as count").first<CountResult>();
  }

  /**
   * Restricts a `users` query to the members of the current organisation.
   *
   * `users` is an instance table on purpose - a person is one identity across
   * every org they belong to, which is what makes `users.email` globally unique
   * and what lets the org switcher exist at all. The consequence, until I3f, was
   * that the admin's Users screen listed *every* user on the instance: an
   * administrator of one tenant read the names and email addresses of every
   * other tenant's people. `org_members` is where access lives, so it is what
   * the listing screens filter on.
   *
   * A `whereIn` sub-select rather than a join, because `users` and `org_members`
   * share `created_at` and `updated_at`: a join would make the unqualified column
   * list ambiguous, and qualifying it would be one more thing to keep in step
   * with upstream's.
   *
   * Under `runAcrossOrgs` the org is null and nothing is applied, which is what
   * that function is for: a caller that genuinely wants every user on the
   * instance says so. With no context at all this throws, by the same rule every
   * scoped query follows.
   */
  private restrictToOrgMembers(query: KnexType.QueryBuilder): KnexType.QueryBuilder {
    const orgId = requireOrgId("users");
    if (orgId === null) return query;
    return query.whereIn("users.id", this.knexUnscoped("org_members").where("org_id", orgId).select("user_id"));
  }

  /**
   * How many users the current org has, for the admin list's pagination.
   *
   * Deliberately separate from `getTotalUsers`, which stays instance-wide: the
   * sign-in screen and the public layout use it to ask "has this install got any
   * users at all", and scoping that would make an org with no members of its own
   * report the instance as un-set-up.
   */
  async getOrgUsersCount(filter?: { is_active?: number }): Promise<CountResult | undefined> {
    const query = this.restrictToOrgMembers(this.table("users").count("* as count"));
    if (filter?.is_active !== undefined) {
      query.where("is_active", filter.is_active);
    }
    return await query.first<CountResult>();
  }

  private readonly userColumns = [
    "id",
    "email",
    "name",
    "is_active",
    "is_verified",
    "is_owner",
    "auth_provider",
    "oidc_issuer",
    "oidc_sub",
    "created_at",
    "updated_at",
  ] as const;

  private async enrichWithRoleIds(user: Record<string, unknown>): Promise<UserRecordPublic> {
    const roleIds = await this.getUserRoleIds(user.id as number);
    return { ...user, role_ids: roleIds } as UserRecordPublic;
  }

  private async enrichManyWithRoleIds(users: Record<string, unknown>[]): Promise<UserRecordPublic[]> {
    if (users.length === 0) return [];
    const userIds = users.map((u) => u.id as number);
    const roleRows = await this.table("users_roles")
      .join("roles", "users_roles.roles_id", "roles.id")
      .whereIn("users_roles.users_id", userIds)
      .where("roles.status", "ACTIVE")
      .select("users_roles.users_id as users_id", "roles.id as role_id");
    const roleMap = new Map<number, string[]>();
    for (const row of roleRows) {
      const list = roleMap.get(row.users_id) || [];
      list.push(row.role_id);
      roleMap.set(row.users_id, list);
    }
    return users.map((u) => ({ ...u, role_ids: roleMap.get(u.id as number) || [] }) as UserRecordPublic);
  }

  async getUserByEmail(email: string): Promise<UserRecordPublic | undefined> {
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) return undefined;
    const row = await this.table("users")
      .select(...this.userColumns)
      .whereRaw("LOWER(email) = ?", [normalizedEmail]) // portable across sqlite, postgres, mysql
      .first();
    if (!row) return undefined;
    return await this.enrichWithRoleIds(row);
  }

<<<<<<< HEAD
  async getUserPasswordHashById(id: number): Promise<{ password_hash: string } | undefined> {
    return await this.table("users").select("password_hash").where("id", id).first();
=======
  /** What a session token is checked against. Neither value may reach a client, page data or a log. */
  async getUserPasswordHashById(id: number): Promise<{ password_hash: string; session_version: number } | undefined> {
    return await this.knex("users").select("password_hash", "session_version").where("id", id).first();
>>>>>>> fa1ffd13c8619d61856bf488247cfbb0503fac39
  }

  async getUserPasswordHashesByIds(ids: number[]): Promise<{ id: number; password_hash: string }[]> {
    if (ids.length === 0) return [];
    return await this.table("users").select("id", "password_hash").whereIn("id", ids);
  }

  async getUserById(id: number): Promise<UserRecordPublic | undefined> {
    const row = await this.table("users")
      .select(...this.userColumns)
      .where("id", id)
      .first();
    if (!row) return undefined;
    return await this.enrichWithRoleIds(row);
  }

  async insertUser(data: UserRecordInsert): Promise<number[]> {
    const dbType = GetDbType();

    const insertData = {
      email: data.email,
      name: data.name,
      password_hash: data.password_hash,
      is_owner: data.is_owner || "NO",
      auth_provider: data.auth_provider || "local",
      oidc_issuer: data.oidc_issuer || null,
      oidc_sub: data.oidc_sub || null,
      created_at: this.knexUnscoped.fn.now(),
      updated_at: this.knexUnscoped.fn.now(),
    };

    let userId: number;
    if (dbType === "postgresql") {
      const [row] = await this.table("users").insert(insertData).returning("id");
      userId = typeof row === "object" ? (row as { id: number }).id : (row as number);
    } else {
      const result = await this.table("users").insert(insertData);
      userId = result[0];
    }

    if (data.role_ids && data.role_ids.length > 0) {
      const roleInserts = data.role_ids.map((roleId) => ({
        users_id: userId,
        roles_id: roleId,
      }));
      await this.table("users_roles").insert(roleInserts);
    }

    // I3d: membership, without which the user cannot use the admin at all.
    //
    // `requireOrg` 403s any session whose org the user is not a member of, and
    // `users` is an instance table - a person is one identity across every org -
    // so nothing else about creating a user establishes which tenant they belong
    // to. Phase 1's migration made every pre-existing user a member of the
    // default org; this is the same fact for everyone created afterwards.
    //
    // Written through `knexUnscoped` because `org_members` is how an org is
    // found and is therefore never org-scoped; the org comes from the context
    // the caller is already running in.
    await this.knexUnscoped("org_members")
      .insert({
        org_id: currentOrgIdOrDefault(),
        user_id: userId,
        is_org_owner: (data.is_owner || "NO") === "YES",
        perms_epoch: 0,
      })
      .onConflict(["org_id", "user_id"])
      .ignore();

    return [userId];
  }

  async updateUserPassword(data: { id: number; password_hash: string }): Promise<number> {
<<<<<<< HEAD
    return await this.table("users").where({ id: data.id }).update({
      password_hash: data.password_hash,
      updated_at: this.knexUnscoped.fn.now(),
    });
=======
    return await this.writePassword({ id: data.id }, data.password_hash);
  }

  /** Knex puts the values of a failed query into its error, so that error, which holds the hash, stops here. */
  private async writePassword(where: { id: number; password_hash?: string }, password_hash: string): Promise<number> {
    try {
      return await this.knex("users").where(where).update({ password_hash, updated_at: this.knex.fn.now() });
    } catch {
      throw new Error("The password could not be saved because of a database error");
    }
>>>>>>> fa1ffd13c8619d61856bf488247cfbb0503fac39
  }

  async getAllUsers(): Promise<UserRecordPublic[]> {
    const rows = await this.restrictToOrgMembers(
      this.table("users")
        .select(...this.userColumns)
        .orderBy("created_at", "desc"),
    );
    return await this.enrichManyWithRoleIds(rows);
  }

  async getUsersPaginated(page: number, limit: number, filter?: { is_active?: number }): Promise<UserRecordPublic[]> {
    const query = this.restrictToOrgMembers(
      this.table("users")
        .select(...this.userColumns)
        .orderBy("created_at", "desc")
        .limit(limit)
        .offset((page - 1) * limit),
    );
    if (filter?.is_active !== undefined) {
      query.where("is_active", filter.is_active);
    }
    const rows = await query;
    return await this.enrichManyWithRoleIds(rows);
  }

  async getTotalUsers(filter?: { is_active?: number }): Promise<CountResult | undefined> {
    const query = this.table("users").count("* as count");
    if (filter?.is_active !== undefined) {
      query.where("is_active", filter.is_active);
    }
    return await query.first<CountResult>();
  }

  async updateUserName(id: number, name: string): Promise<number> {
    return await this.table("users").where({ id }).update({
      name,
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  async updateUserProfile(id: number, data: { name?: string; email?: string }): Promise<number> {
    const updateData: Record<string, unknown> = { updated_at: this.knexUnscoped.fn.now() };
    if (data.name !== undefined) updateData.name = data.name;
    if (data.email !== undefined) updateData.email = data.email;
    return await this.table("users").where({ id }).update(updateData);
  }

  async updateUserRoles(id: number, roleIds: string[]): Promise<void> {
<<<<<<< HEAD
    await this.table("users_roles").where("users_id", id).delete();
    if (roleIds.length > 0) {
      const inserts = roleIds.map((roleId) => ({
        users_id: id,
        roles_id: roleId,
        created_at: this.knexUnscoped.fn.now(),
        updated_at: this.knexUnscoped.fn.now(),
      }));
      await this.table("users_roles").insert(inserts);
    }
    await this.table("users").where({ id }).update({ updated_at: this.knexUnscoped.fn.now() });
=======
    await this.knex.transaction(async (trx) => {
      await trx("users_roles").where("users_id", id).delete();
      if (roleIds.length > 0) {
        const inserts = roleIds.map((roleId) => ({
          users_id: id,
          roles_id: roleId,
          created_at: trx.fn.now(),
          updated_at: trx.fn.now(),
        }));
        await trx("users_roles").insert(inserts);
      }
      await trx("users").where({ id }).update({ updated_at: trx.fn.now() });
    });
>>>>>>> fa1ffd13c8619d61856bf488247cfbb0503fac39
  }

  /** Also ends every session of the user, so that activating the user again does not bring an old one back. */
  async updateUserIsActive(id: number, is_active: number): Promise<number> {
<<<<<<< HEAD
    return await this.table("users").where({ id }).update({
      is_active,
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  async updateUserPasswordById(data: { id: number; password_hash: string }): Promise<number> {
    return await this.table("users").where({ id: data.id }).update({
      password_hash: data.password_hash,
      updated_at: this.knexUnscoped.fn.now(),
    });
=======
    return await this.knex("users")
      .where({ id })
      .update({
        is_active,
        session_version: this.knex.raw("session_version + 1"),
        updated_at: this.knex.fn.now(),
      });
  }

  async endUserSessions(id: number): Promise<number> {
    return await this.knex("users")
      .where({ id })
      .update({ session_version: this.knex.raw("session_version + 1"), updated_at: this.knex.fn.now() });
  }

  /** Changes the password only while the stored hash is still the one the caller read. Returns 0 otherwise. */
  async replaceUserPassword(data: { id: number; old_password_hash: string; password_hash: string }): Promise<number> {
    return await this.writePassword({ id: data.id, password_hash: data.old_password_hash }, data.password_hash);
>>>>>>> fa1ffd13c8619d61856bf488247cfbb0503fac39
  }

  async updateIsVerified(id: number, is_verified: number): Promise<number> {
    return await this.table("users").where({ id }).update({
      is_verified: is_verified,
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  // ============ API Keys ============

  async createNewApiKey(data: ApiKeyRecordInsert): Promise<number[]> {
    return await this.table("api_keys").insert({
      name: data.name,
      hashed_key: data.hashed_key,
      masked_key: data.masked_key,
      // Falls back to full access so that any caller which predates scoping and
      // omits the field keeps producing the key it used to produce.
      scopes: data.scopes ?? '["*"]',
      expires_at: data.expires_at ?? null,
      created_by: data.created_by ?? null,
      rotated_from: data.rotated_from ?? null,
      key_prefix: data.key_prefix ?? null,
      // **Omitted when the caller does not name one**, rather than defaulted to
      // null. `api_keys` is a tenant table, so `this.table().insert` stamps the
      // ambient org onto the row - and it does that by spreading the row *after*
      // the stamp, so an explicit `org_id: null` here silently won that spread
      // and every key minted from an admin session hit the NOT NULL constraint.
      // Creating an API key was impossible. Passing one through is still
      // supported, for the seeds and scripts that write outside an org context.
      ...(data.org_id !== undefined && data.org_id !== null ? { org_id: data.org_id } : {}),
      created_at: this.knexUnscoped.fn.now(),
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  async updateApiKeyStatus(data: { id: number; status: string }): Promise<number> {
    return await this.table("api_keys").where({ id: data.id }).update({
      status: data.status,
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  async deleteApiKey(id: number): Promise<number> {
    return await this.table("api_keys").where({ id }).delete();
  }

  async getApiKeyByHashedKey(hashed_key: string): Promise<ApiKeyRecord | undefined> {
    return await this.table("api_keys").where("hashed_key", hashed_key).first();
  }

  async getApiKeyById(id: number): Promise<ApiKeyRecord | undefined> {
    return await this.table("api_keys").where("id", id).first();
  }

  /**
   * Every key, without the hash.
   *
   * The column list is explicit rather than `select *` precisely so that
   * `hashed_key` cannot come back. This method feeds the admin screen, and the
   * previous `select *` shipped the HMAC of every key to any browser holding
   * `api_keys.read`.
   */
  async getAllApiKeys(): Promise<ApiKeyRecordPublic[]> {
    return await this.table("api_keys")
      .select(
        "id",
        "name",
        "masked_key",
        "status",
        "created_at",
        "updated_at",
        "scopes",
        "expires_at",
        "last_used_at",
        "last_used_ip",
        "created_by",
        "rotated_from",
        "revoked_at",
        "key_prefix",
        "org_id",
      )
      .orderBy("id", "desc");
  }

  /**
   * Records that a key was just used, at most once per stale window.
   *
   * The `last_used_at < staleBefore` guard is the same one `touchSession` uses,
   * and it is the database-side half of the throttle: even when the Redis gate
   * in front of it is unavailable, an active key produces one write a minute
   * rather than one per request.
   */
  async touchApiKey(id: number, now: number, ip: string | null, staleBefore: number): Promise<void> {
    await this.table("api_keys")
      .where("id", id)
      .andWhere((builder) => builder.whereNull("last_used_at").orWhere("last_used_at", "<", staleBefore))
      .update({ last_used_at: now, last_used_ip: ip });
  }

  /** One-way. A revoked key never authenticates again, whatever its status says. */
  async revokeApiKey(id: number, now: number): Promise<number> {
    return await this.table("api_keys").where("id", id).whereNull("revoked_at").update({
      revoked_at: now,
      status: "INACTIVE",
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  /** Renames a key and sets its expiry, which is what rotation does to the outgoing key. */
  async retireApiKey(id: number, name: string, expiresAt: number): Promise<number> {
    return await this.table("api_keys").where("id", id).update({
      name,
      expires_at: expiresAt,
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  // ============ Invitations ============

  // ============ Roles ============

  async getRoleById(id: string): Promise<RoleRecord | undefined> {
    return await this.table("roles").where("id", id).first();
  }

  async getAllRoles(): Promise<RoleRecord[]> {
    return await this.table("roles").orderBy("created_at", "asc");
  }

  async insertRole(data: { id: string; role_name: string; readonly?: number }): Promise<void> {
    await this.table("roles").insert({
      id: data.id,
      role_name: data.role_name,
      readonly: data.readonly ?? 0,
      status: "ACTIVE",
      created_at: this.knexUnscoped.fn.now(),
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  async updateRole(id: string, data: { role_name?: string; status?: string }): Promise<number> {
    const updateData: Record<string, unknown> = { updated_at: this.knexUnscoped.fn.now() };
    if (data.role_name !== undefined) updateData.role_name = data.role_name;
    if (data.status !== undefined) updateData.status = data.status;
    return await this.table("roles").where("id", id).update(updateData);
  }

  async deleteRole(id: string): Promise<number> {
    return await this.table("roles").where("id", id).delete();
  }

  async getUsersCountByRoleId(roleId: string): Promise<number> {
    const result = await this.table("users_roles").where("roles_id", roleId).count("* as count").first<CountResult>();
    return result ? Number(result.count) : 0;
  }

  async migrateUsersRole(fromRoleId: string, toRoleId: string): Promise<void> {
<<<<<<< HEAD
    // Find users who already have the target role to avoid duplicate PK
    const usersWithTarget = this.table("users_roles").where("roles_id", toRoleId).select("users_id");
=======
    // Find users who already have the target role to avoid duplicate PK.
    // MySQL 8 only accepts the updated table in a subquery through a derived table that DISTINCT keeps separate.
    const targetHolders = this.knex("users_roles")
      .where("roles_id", toRoleId)
      .distinct("users_id")
      .as("target_holders");
    const usersWithTarget = this.knex.select("users_id").from(targetHolders);
>>>>>>> fa1ffd13c8619d61856bf488247cfbb0503fac39

    // Update users who don't already have the target role
    await this.table("users_roles").where("roles_id", fromRoleId).whereNotIn("users_id", usersWithTarget).update({
      roles_id: toRoleId,
      updated_at: this.knexUnscoped.fn.now(),
    });

    // Delete remaining assignments (users who already had the target role)
    await this.table("users_roles").where("roles_id", fromRoleId).delete();
  }

  // ============ Role Permissions ============

  async getRolePermissions(roleId: string): Promise<RolePermissionRecord[]> {
    return await this.table("roles_permissions").where("roles_id", roleId);
  }

  async getAllPermissions(): Promise<Array<{ id: string; permission_name: string }>> {
    return await this.table("permissions").select("id", "permission_name").orderBy("id", "asc");
  }

  async addRolePermission(roleId: string, permissionId: string): Promise<void> {
    await this.table("roles_permissions").insert({
      roles_id: roleId,
      permissions_id: permissionId,
      status: "ACTIVE",
      created_at: this.knexUnscoped.fn.now(),
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  async removeRolePermission(roleId: string, permissionId: string): Promise<number> {
    return await this.table("roles_permissions").where({ roles_id: roleId, permissions_id: permissionId }).delete();
  }

  // ============ Role Users ============

  async getUsersByRoleId(roleId: string): Promise<Array<UserRecordPublic & { roles_id: string }>> {
    const rows = await this.table("users_roles")
      .join("users", "users_roles.users_id", "users.id")
      .where("users_roles.roles_id", roleId)
      .select(
        "users.id",
        "users.email",
        "users.name",
        "users.is_active",
        "users.is_verified",
        "users.is_owner",
        "users.auth_provider",
        "users.oidc_issuer",
        "users.oidc_sub",
        "users.created_at",
        "users.updated_at",
        "users_roles.roles_id",
      );
    const enriched = await this.enrichManyWithRoleIds(rows);
    return enriched.map((u, i) => ({ ...u, roles_id: rows[i].roles_id }));
  }

  async addUserToRole(roleId: string, userId: number): Promise<void> {
    await this.table("users_roles").insert({
      roles_id: roleId,
      users_id: userId,
      created_at: this.knexUnscoped.fn.now(),
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  async removeUserFromRole(roleId: string, userId: number): Promise<number> {
    return await this.table("users_roles").where({ roles_id: roleId, users_id: userId }).delete();
  }

  async getUserRoleIds(userId: number): Promise<string[]> {
    const rows = await this.table("users_roles")
      .join("roles", function () {
        this.on("users_roles.roles_id", "roles.id");
      })
      .where("users_roles.users_id", userId)
      .where("roles.status", "ACTIVE")
      .distinct("roles.id as id")
      .select();
    return rows.map((r: { id: string }) => r.id);
  }

  async getUserPermissionIds(userId: number): Promise<string[]> {
    // `knex` here is only ever used for `knex.raw` inside the join callbacks;
    // the query itself starts from the org-scoped builder.
    const knex = this.knexUnscoped;
    const rows = await this.table("users_roles")
      .join("roles", function () {
        this.on("users_roles.roles_id", "roles.id").andOn("roles.status", knex.raw("?", ["ACTIVE"]));
      })
      .join("roles_permissions", function () {
        this.on("roles_permissions.roles_id", "roles.id").andOn("roles_permissions.status", knex.raw("?", ["ACTIVE"]));
      })
      .where("users_roles.users_id", userId)
      .distinct("roles_permissions.permissions_id as id")
      .select();
    return rows.map((r: { id: string }) => r.id);
  }

  async getUserPermissionIdsAllRoles(userId: number): Promise<string[]> {
    const rows = await this.knex("users_roles")
      .join("roles_permissions", "roles_permissions.roles_id", "users_roles.roles_id")
      .where("users_roles.users_id", userId)
      .distinct("roles_permissions.permissions_id as id")
      .select();
    return rows.map((r: { id: string }) => r.id);
  }

  // ============ OIDC ============

  /**
   * The account a provider's subject belongs to.
   *
   * By issuer and subject together: a `sub` is only unique within the provider
   * that issued it, and each org brings its own provider, so looking up by `sub`
   * alone would let one org's provider sign in as another org's user.
   */
  async getUserByOidcSubject(issuer: string, oidcSub: string): Promise<UserRecordPublic | undefined> {
    const row = await this.table("users")
      .select(...this.userColumns)
      .where({ oidc_issuer: issuer, oidc_sub: oidcSub })
      .first();
    if (!row) return undefined;
    return await this.enrichWithRoleIds(row);
  }

  // ============ OIDC Group-Role Mappings ============

  async getAllOidcGroupRoleMappings(): Promise<OidcGroupRoleMappingRecord[]> {
    return await this.table("oidc_group_role_mappings").orderBy("oidc_group", "asc");
  }

  async getOidcGroupRoleMappingByGroup(oidcGroup: string): Promise<OidcGroupRoleMappingRecord | undefined> {
    return await this.table("oidc_group_role_mappings").where("oidc_group", oidcGroup).first();
  }

  async upsertOidcGroupRoleMapping(data: OidcGroupRoleMappingInsert): Promise<void> {
    const existing = await this.getOidcGroupRoleMappingByGroup(data.oidc_group);
    if (existing) {
      await this.table("oidc_group_role_mappings").where("id", existing.id).update({
        role_id: data.role_id,
        updated_at: this.knexUnscoped.fn.now(),
      });
    } else {
      await this.table("oidc_group_role_mappings").insert({
        oidc_group: data.oidc_group,
        role_id: data.role_id,
        created_at: this.knexUnscoped.fn.now(),
        updated_at: this.knexUnscoped.fn.now(),
      });
    }
  }

  async deleteOidcGroupRoleMapping(id: number): Promise<number> {
    return await this.table("oidc_group_role_mappings").where({ id }).delete();
  }

  async getOidcRoleIdsForGroups(oidcGroups: string[]): Promise<string[]> {
    if (oidcGroups.length === 0) return [];
    const rows = await this.table("oidc_group_role_mappings")
      .whereIn("oidc_group", oidcGroups)
      .join("roles", "oidc_group_role_mappings.role_id", "roles.id")
      .where("roles.status", "ACTIVE")
      .distinct("roles.id as id")
      .select();
    return rows.map((r: { id: string }) => r.id);
  }
}

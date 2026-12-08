import { BaseRepository } from "./base.js";

/** KENER-69. Which status pages a role's page writes are limited to. */
export class RolePageScopeRepository extends BaseRepository {
  /** The stored page ids, deleted pages (negative) included. Empty means every page. */
  async getRolePageScope(roleId: string): Promise<number[]> {
    const rows = await this.table("role_page_scope")
      .where("roles_id", roleId)
      .orderBy("page_id", "asc")
      .select("page_id");
    return rows.map((r: { page_id: number }) => Number(r.page_id));
  }

  /** Call inside a transaction: between the two statements the role is unlimited. */
  async replaceRolePageScope(roleId: string, pageIds: number[]): Promise<void> {
    await this.table("role_page_scope").where("roles_id", roleId).delete();
    if (pageIds.length === 0) return;
    await this.table("role_page_scope").insert(
      pageIds.map((pageId) => ({ roles_id: roleId, page_id: pageId, created_at: this.knexUnscoped.fn.now() })),
    );
  }

  /**
   * Keeps a deleted page's rows, so their roles stay limited, under an id no page
   * can get. SQLite hands the highest id out again after a restore from backup.
   */
  async retirePageFromRoleScopes(pageId: number): Promise<void> {
    await this.table("role_page_scope").where("page_id", pageId).update({ page_id: -pageId });
  }

  /**
   * One row per page of every role through which the user holds `permissionId`,
   * and one with a null `page_id` for each such role that is unlimited.
   */
  async getUserRolePageScopes(
    userId: number,
    permissionId: string,
  ): Promise<Array<{ role_id: string; page_id: number | null }>> {
    const knex = this.knexUnscoped;
    return await this.table("users_roles")
      .join("roles", function () {
        this.on("users_roles.roles_id", "roles.id").andOn("roles.status", knex.raw("?", ["ACTIVE"]));
      })
      .join("roles_permissions", function () {
        this.on("roles_permissions.roles_id", "roles.id").andOn("roles_permissions.status", knex.raw("?", ["ACTIVE"]));
      })
      .leftJoin("role_page_scope", "role_page_scope.roles_id", "roles.id")
      .where("users_roles.users_id", userId)
      .where("roles_permissions.permissions_id", permissionId)
      .select("roles.id as role_id", "role_page_scope.page_id as page_id");
  }
}

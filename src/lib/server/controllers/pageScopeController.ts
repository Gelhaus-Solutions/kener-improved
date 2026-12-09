import db from "$lib/server/db/db.js";

/**
 * KENER-69. A role can be limited to some of its org's status pages.
 *
 * The limit belongs to the role, so it applies to what a user may do *through*
 * that role. A user holding a permission through any unlimited role is not
 * limited for it; otherwise they get the pages of all the roles that grant it.
 */

export interface RolePageScope {
  /** False: every page of the org. */
  restricted: boolean;
  /** The pages that still exist. Empty on a restricted role whose pages are gone. */
  page_ids: number[];
}

/** The permissions under which an action's writes are narrowed to a role's pages. */
export const PAGE_LIMITED_PERMISSIONS: ReadonlySet<string> = new Set([
  "pages.write",
  "monitors.write",
  "incidents.write",
  "maintenances.write",
  "alerts.write",
  "slo.write",
  "triggers.write",
  "probes.write",
]);

/** The pages the user may use `permissionId` on, or null for every page. */
export async function GetUserPageScope(userId: number, permissionId: string): Promise<Set<number> | null> {
  const rows = await db.getUserRolePageScopes(userId, permissionId);
  if (rows.some((row) => row.page_id === null)) return null;
  // No rows at all is a caller who does not hold the permission: no pages.
  return new Set(rows.map((row) => Number(row.page_id)));
}

export async function GetRolePageScope(roleId: string): Promise<RolePageScope> {
  if (!(await db.getRoleById(roleId))) {
    throw new Error(`Role "${roleId}" not found`);
  }
  const stored = await db.getRolePageScope(roleId);
  const existing = new Set((await db.getAllPages()).map((page) => page.id));
  return { restricted: stored.length > 0, page_ids: stored.filter((id) => existing.has(id)) };
}

/** An empty list lifts the limit. */
export async function SetRolePageScope(roleId: string, pageIds: number[]): Promise<RolePageScope> {
  const role = await db.getRoleById(roleId);
  if (!role) {
    throw new Error(`Role "${roleId}" not found`);
  }
  // admin, editor and member: limiting `admin` could leave nobody able to manage a page.
  if (role.readonly === 1) {
    throw new Error("Readonly roles cannot be limited to pages");
  }

  const wanted = [...new Set(pageIds)];
  const existing = new Set((await db.getAllPages()).map((page) => page.id));
  const unknown = wanted.filter((id) => !existing.has(id));
  if (unknown.length > 0) {
    throw new Error(`Unknown page id: ${unknown.join(", ")}`);
  }

  await db.withTransaction(() => db.replaceRolePageScope(roleId, wanted));
  return await GetRolePageScope(roleId);
}

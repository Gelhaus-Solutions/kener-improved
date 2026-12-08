/** KENER-69. The one Save of a role's Permissions sheet. */

export interface PageLimit {
  restricted: boolean;
  page_ids: number[];
}

interface RoleAccess {
  roleId: string;
  permissionIds: string[];
  /** The page limit the server holds, as far as this sheet knows. */
  saved: PageLimit;
  wanted: PageLimit;
  /** Called once a new limit is stored: a retry compares against it. */
  limitSaved: (limit: PageLimit) => void;
}

const same = (a: number[], b: number[]) => a.length === b.length && a.every((id) => b.includes(id));

export async function saveRoleAccess(
  call: (action: string, data: Record<string, unknown>) => Promise<unknown>,
  { roleId, permissionIds, saved, wanted, limitSaved }: RoleAccess,
): Promise<void> {
  const { restricted, page_ids } = wanted;
  // The server reads an empty list as "no limit".
  if (restricted && page_ids.length === 0) throw new Error("Pick at least one page.");

  const changed = restricted !== saved.restricted || (restricted && !same(page_ids, saved.page_ids));
  const limit = async () => {
    if (!changed) return;
    await call("setRolePageScope", { role_id: roleId, page_ids: restricted ? page_ids : [] });
    limitSaved(wanted);
  };

  // A limit goes on before the new grants and comes off after them, so a failure
  // between the two calls does not leave the role with more than was asked for.
  if (restricted) await limit();
  await call("updateRolePermissions", { roleId, permissionIds });
  if (!restricted) await limit();
}

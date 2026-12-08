import { GetRolePageScope, SetRolePageScope } from "$lib/server/controllers/pageScopeController.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  role_id: string;
  /** Empty lifts the limit. */
  page_ids: number[];
}

/** KENER-69. Limits a role to some status pages. */
export default {
  action: "setRolePageScope",
  schema: (data) => {
    const { role_id, page_ids } = data;
    if (typeof role_id !== "string" || !role_id) throw new ActionError(400, "role_id is required");
    // A missing list must not read as an empty one, which would lift the limit.
    if (!Array.isArray(page_ids) || !page_ids.every((id) => Number.isSafeInteger(id))) {
      throw new ActionError(400, "page_ids must be a list of page ids");
    }
    return { role_id, page_ids: page_ids as number[] };
  },
  audit: { targetType: "role", snapshot: async (data) => await GetRolePageScope(data.role_id) },
  handler: async (data: Payload) => await SetRolePageScope(data.role_id, data.page_ids),
} satisfies ActionDefinition<Payload>;

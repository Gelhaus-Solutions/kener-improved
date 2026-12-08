import { GetAllPages } from "$lib/server/controllers/pagesController.js";
import { GetRolePageScope } from "$lib/server/controllers/pageScopeController.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  role_id: string;
}

/**
 * KENER-69. The status pages a role is limited to, and the pages to choose from:
 * whoever may edit a role need not hold `pages.read`.
 */
export default {
  action: "getRolePageScope",
  schema: (data) => {
    if (typeof data.role_id !== "string" || !data.role_id) throw new ActionError(400, "role_id is required");
    return { role_id: data.role_id };
  },
  handler: async (data: Payload) => ({
    ...(await GetRolePageScope(data.role_id)),
    pages: (await GetAllPages()).map(({ id, page_path, page_title }) => ({ id, page_path, page_title })),
  }),
} satisfies ActionDefinition<Payload>;

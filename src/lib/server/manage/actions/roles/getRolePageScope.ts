import { GetRolePageScope } from "$lib/server/controllers/pageScopeController.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  role_id: string;
}

/** KENER-69. The status pages a role is limited to. */
export default {
  action: "getRolePageScope",
  schema: (data) => {
    if (typeof data.role_id !== "string" || !data.role_id) throw new ActionError(400, "role_id is required");
    return { role_id: data.role_id };
  },
  handler: async (data: Payload) => await GetRolePageScope(data.role_id),
} satisfies ActionDefinition<Payload>;

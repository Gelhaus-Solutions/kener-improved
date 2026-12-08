import { GetUserPageScope } from "$lib/server/controllers/pageScopeController.js";
import type { ActionContext, ActionDefinition } from "../../types.js";

/**
 * KENER-69. The pages the caller may edit, or null when no page limit applies to
 * them, which includes a caller without `pages.write`.
 */
export default {
  action: "getMyPageLimit",
  handler: async (_data: unknown, ctx: ActionContext) => {
    if (!ctx.permissions.has("pages.write")) return { page_ids: null };
    const scope = await GetUserPageScope(ctx.user.id, "pages.write");
    return { page_ids: scope && [...scope] };
  },
} satisfies ActionDefinition<unknown>;

import { CreateScimToken } from "$lib/server/scim/token.js";
import type { ActionContext, ActionDefinition } from "../../types.js";

/**
 * KENER-166. Creates the org's SCIM token, or replaces it: the previous one
 * stops working at once. The token is in this response only.
 */
export default {
  action: "createScimToken",
  audit: { targetType: "scim_token" },
  handler: async (_data: Record<string, never>, ctx: ActionContext) => {
    const { token, status } = await CreateScimToken(ctx.user.id);
    return { secret: token, token: status };
  },
} satisfies ActionDefinition<Record<string, never>>;

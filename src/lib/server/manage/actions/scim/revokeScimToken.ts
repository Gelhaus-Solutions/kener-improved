import { RevokeScimToken } from "$lib/server/scim/token.js";
import type { ActionDefinition } from "../../types.js";

/** KENER-166. Deletes the org's SCIM token; provisioning stops until a new one is created. */
export default {
  action: "revokeScimToken",
  audit: { targetType: "scim_token" },
  handler: async () => ({ revoked: await RevokeScimToken() }),
} satisfies ActionDefinition<Record<string, never>>;

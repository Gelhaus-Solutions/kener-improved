import { GetScimTokenStatus } from "$lib/server/scim/token.js";
import type { ActionDefinition } from "../../types.js";

/** KENER-166. Whether the org has a SCIM token, with its last four characters and last use. Never the token. */
export default {
  action: "getScimToken",
  audit: false,
  handler: async () => ({ token: await GetScimTokenStatus() }),
} satisfies ActionDefinition<Record<string, never>>;

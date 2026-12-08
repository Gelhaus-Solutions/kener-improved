import { GetPageViewers } from "$lib/server/access/pageAccessAdmin.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";

/** KENER-63. The org's page viewers with the pages each may read. Never `users`. */
export default {
  action: "getPageViewers",
  handler: async (_data: LegacyPayload) => GetPageViewers(),
} satisfies ActionDefinition<LegacyPayload>;

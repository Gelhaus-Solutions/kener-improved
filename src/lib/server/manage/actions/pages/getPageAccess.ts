import { GetPageAccess } from "$lib/server/access/pageAccessAdmin.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";

/** KENER-63. Who may open a page: visibility, whether it has a password, its expiry and allowlist. */
export default {
  action: "getPageAccess",
  handler: async (data: LegacyPayload) => GetPageAccess(Number((data as { id?: number }).id)),
} satisfies ActionDefinition<LegacyPayload>;

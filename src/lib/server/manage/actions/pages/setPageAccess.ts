import { GetPageAccess, SetPageAccess, type SetPageAccessInput } from "$lib/server/access/pageAccessAdmin.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";

/**
 * KENER-63. Sets who may open a page. The snapshot is the access view, which
 * says whether there is a password and never carries it or its hash.
 */
export default {
  action: "setPageAccess",
  audit: {
    targetType: "page",
    snapshot: async (data) => {
      const id = Number((data as { id?: number }).id);
      return Number.isFinite(id) ? await GetPageAccess(id).catch(() => undefined) : undefined;
    },
  },
  handler: async (data: LegacyPayload) => SetPageAccess(data as unknown as SetPageAccessInput),
} satisfies ActionDefinition<LegacyPayload>;

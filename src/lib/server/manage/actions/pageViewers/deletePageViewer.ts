import { DeletePageViewer, GetPageViewers } from "$lib/server/access/pageAccessAdmin.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";

/** KENER-63. Removes a page viewer, their grants and their sessions. */
export default {
  action: "deletePageViewer",
  audit: {
    targetType: "page_viewer",
    snapshot: async (data) => {
      const id = Number((data as { id?: number }).id);
      return (await GetPageViewers()).find((viewer) => viewer.id === id);
    },
  },
  handler: async (data: LegacyPayload) => DeletePageViewer(Number((data as { id?: number }).id)),
} satisfies ActionDefinition<LegacyPayload>;

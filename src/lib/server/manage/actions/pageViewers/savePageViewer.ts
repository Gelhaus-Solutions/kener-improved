import { GetPageViewers, SavePageViewer, type SavePageViewerInput } from "$lib/server/access/pageAccessAdmin.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";

/** KENER-63. Adds or changes a page viewer and the pages they may read. */
export default {
  action: "savePageViewer",
  audit: {
    targetType: "page_viewer",
    snapshot: async (data) => {
      const id = Number((data as { id?: number }).id);
      if (!Number.isFinite(id) || id <= 0) return undefined;
      return (await GetPageViewers()).find((viewer) => viewer.id === id);
    },
  },
  handler: async (data: LegacyPayload) => SavePageViewer(data as unknown as SavePageViewerInput),
} satisfies ActionDefinition<LegacyPayload>;

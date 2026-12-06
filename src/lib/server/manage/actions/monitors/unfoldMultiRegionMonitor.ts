import db from "$lib/server/db/db.js";
import { revertFold } from "$lib/server/regions/foldApply.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  monitor_tag?: string;
}

/**
 * B12d. Puts a folded service back as the GROUP it was.
 *
 * Restores from the copy the fold stored, so the members and their weights come
 * back as they were and the members are visible again if they were before. It
 * only works for a service made by a fold, and only for 30 days after it:
 * a service built from scratch has no group to return to.
 */
export default {
  action: "unfoldMultiRegionMonitor",
  audit: { targetType: "monitor" },
  handler: async (data: Payload) => {
    const parentTag = String(data.monitor_tag ?? "").trim();
    if (!parentTag) throw new ActionError(400, "monitor_tag is required");

    const nowSeconds = Math.floor(Date.now() / 1000);
    const fold = await db.getFold(parentTag);
    if (!fold) {
      throw new ActionError(
        404,
        "There is no stored fold for that monitor: it was never folded, or the 30 days passed",
      );
    }
    if (fold.expires_at < nowSeconds) {
      await db.removeFold(parentTag);
      throw new ActionError(410, "The stored fold for that monitor has expired");
    }

    const result = await revertFold(parentTag);
    return { success: true, ...result };
  },
} satisfies ActionDefinition<Payload>;

import { DeleteUpstreamProvider, UpstreamProviderError } from "$lib/server/upstream/providers.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  id?: number | string;
}

/** KENER-73. Removes an upstream status feed and the incidents recorded from it. */
export default {
  action: "deleteUpstreamProvider",
  handler: async (data: Payload) => {
    try {
      return await DeleteUpstreamProvider(Number(data.id));
    } catch (err) {
      if (err instanceof UpstreamProviderError) throw new ActionError(err.status, err.message);
      throw err;
    }
  },
} satisfies ActionDefinition<Payload>;

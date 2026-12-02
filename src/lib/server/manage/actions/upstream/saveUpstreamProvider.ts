import {
  SaveUpstreamProvider,
  UpstreamProviderError,
  type UpstreamProviderInput,
} from "$lib/server/upstream/providers.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload extends UpstreamProviderInput {
  /** Present to edit that provider, absent to add one. */
  id?: number | string;
}

/** KENER-73. Adds an upstream status feed, or edits one. */
export default {
  action: "saveUpstreamProvider",
  handler: async (data: Payload) => {
    const input: UpstreamProviderInput = {
      name: data.name,
      kind: data.kind,
      feed_url: data.feed_url,
      is_active: data.is_active,
    };
    const id = data.id === undefined || data.id === null || data.id === "" ? undefined : Number(data.id);
    try {
      return await SaveUpstreamProvider(input, id);
    } catch (err) {
      if (err instanceof UpstreamProviderError) throw new ActionError(err.status, err.message);
      throw err;
    }
  },
} satisfies ActionDefinition<Payload>;

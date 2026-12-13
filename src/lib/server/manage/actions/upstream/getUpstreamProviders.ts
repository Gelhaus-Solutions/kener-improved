import { GetUpstreamProviders } from "$lib/server/upstream/providers.js";
import type { ActionDefinition } from "../../types.js";

/** KENER-73. The configured upstream status feeds, with what each reports open. */
export default {
  action: "getUpstreamProviders",
  handler: async () => await GetUpstreamProviders(),
} satisfies ActionDefinition<Record<string, unknown>>;

import { OidcCallbackUrls } from "$lib/server/http/oidcCallbackUrl.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";

/** The redirect URIs to register with the provider of the org being managed, null without `ORIGIN`. */
export default {
  action: "getOidcCallbackUrls",
  handler: async (_data: LegacyPayload, ctx) => {
    const origin = process.env.ORIGIN;
    return origin ? await OidcCallbackUrls(ctx.orgId, origin) : null;
  },
} satisfies ActionDefinition<LegacyPayload>;

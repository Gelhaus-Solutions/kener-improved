import type { RequestHandler } from "@sveltejs/kit";
import { scimResponse, withScim } from "$lib/server/scim/http";
import { ScimError, listResponse, resourceTypes } from "$lib/server/scim/protocol";

export const GET: RequestHandler = (event) =>
  withScim(event, async (ctx) => {
    const all = resourceTypes(ctx.baseUrl);
    if (!event.params.id) return scimResponse(listResponse(all, all.length, 1));
    const one = all.find((r) => r.id === event.params.id);
    if (!one) throw new ScimError(404, "Resource type not found");
    return scimResponse(one);
  });

import type { RequestHandler } from "@sveltejs/kit";
import { scimResponse, withScim } from "$lib/server/scim/http";
import { ScimError, listResponse, schemas } from "$lib/server/scim/protocol";

export const GET: RequestHandler = (event) =>
  withScim(event, async (ctx) => {
    const all = schemas(ctx.baseUrl);
    if (!event.params.id) return scimResponse(listResponse(all, all.length, 1));
    const one = all.find((s) => s.id === event.params.id);
    if (!one) throw new ScimError(404, "Schema not found");
    return scimResponse(one);
  });

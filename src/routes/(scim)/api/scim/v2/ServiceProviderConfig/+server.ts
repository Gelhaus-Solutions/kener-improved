import type { RequestHandler } from "@sveltejs/kit";
import { scimResponse, withScim } from "$lib/server/scim/http";
import { serviceProviderConfig } from "$lib/server/scim/protocol";

export const GET: RequestHandler = (event) =>
  withScim(event, async (ctx) => scimResponse(serviceProviderConfig(`${ctx.url.origin}/docs/v4/scim`)));

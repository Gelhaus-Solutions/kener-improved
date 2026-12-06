import type { RequestHandler } from "@sveltejs/kit";
import { scimResponse, scimWrite, withScim } from "$lib/server/scim/http";
import { CreateScimUser, ListScimUsers } from "$lib/server/scim/users";

export const GET: RequestHandler = (event) =>
  withScim(event, async (ctx) => scimResponse(await ListScimUsers(ctx.url.searchParams, ctx.baseUrl)));

export const POST: RequestHandler = (event) =>
  withScim(event, async (ctx) => {
    return scimWrite(event, ctx, "scim.user.create", { type: "user", id: null }, async () => {
      const result = await CreateScimUser(await ctx.body(), ctx.baseUrl);
      return { ...result, targetId: result.userId };
    });
  });

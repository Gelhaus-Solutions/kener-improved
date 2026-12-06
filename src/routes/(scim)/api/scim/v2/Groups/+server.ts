import type { RequestHandler } from "@sveltejs/kit";
import { scimResponse, scimWrite, withScim } from "$lib/server/scim/http";
import { CreateScimGroup, ListScimGroups } from "$lib/server/scim/groups";

export const GET: RequestHandler = (event) =>
  withScim(event, async (ctx) => scimResponse(await ListScimGroups(ctx.url.searchParams, ctx.baseUrl)));

export const POST: RequestHandler = (event) =>
  withScim(event, async (ctx) => {
    return scimWrite(event, ctx, "scim.group.create", { type: "group", id: null }, async () => {
      const result = await CreateScimGroup(await ctx.body(), ctx.baseUrl);
      return { ...result, targetId: result.groupId };
    });
  });

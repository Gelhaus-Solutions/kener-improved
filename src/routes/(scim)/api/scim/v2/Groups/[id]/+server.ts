import type { RequestHandler } from "@sveltejs/kit";
import { scimResponse, scimWrite, withScim } from "$lib/server/scim/http";
import { DeleteScimGroup, GetScimGroup, PatchScimGroup, ReplaceScimGroup } from "$lib/server/scim/groups";

export const GET: RequestHandler = (event) =>
  withScim(event, async (ctx) => scimResponse(await GetScimGroup(event.params.id ?? "", ctx.baseUrl)));

export const PUT: RequestHandler = (event) =>
  withScim(event, async (ctx) => {
    const id = event.params.id ?? "";
    return scimWrite(event, ctx, "scim.group.replace", { type: "group", id }, async () => {
      const result = await ReplaceScimGroup(id, await ctx.body(), ctx.baseUrl);
      return { ...result, targetId: result.groupId };
    });
  });

export const PATCH: RequestHandler = (event) =>
  withScim(event, async (ctx) => {
    const id = event.params.id ?? "";
    return scimWrite(event, ctx, "scim.group.patch", { type: "group", id }, async () => {
      const result = await PatchScimGroup(id, await ctx.patchOps(), ctx.baseUrl);
      return { ...result, targetId: result.groupId };
    });
  });

export const DELETE: RequestHandler = (event) =>
  withScim(event, async (ctx) => {
    const id = event.params.id ?? "";
    return scimWrite(event, ctx, "scim.group.delete", { type: "group", id }, async () => {
      const result = await DeleteScimGroup(id);
      return { ...result, targetId: result.groupId };
    });
  });

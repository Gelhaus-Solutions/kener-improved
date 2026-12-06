import type { RequestHandler } from "@sveltejs/kit";
import { scimResponse, scimWrite, withScim } from "$lib/server/scim/http";
import { DeleteScimUser, GetScimUser, PatchScimUser, ReplaceScimUser } from "$lib/server/scim/users";

export const GET: RequestHandler = (event) =>
  withScim(event, async (ctx) => scimResponse(await GetScimUser(event.params.id ?? "", ctx.baseUrl)));

export const PUT: RequestHandler = (event) =>
  withScim(event, async (ctx) => {
    const id = event.params.id ?? "";
    return scimWrite(event, ctx, "scim.user.replace", { type: "user", id }, async () => {
      const result = await ReplaceScimUser(id, await ctx.body(), ctx.baseUrl);
      return { ...result, targetId: result.userId };
    });
  });

export const PATCH: RequestHandler = (event) =>
  withScim(event, async (ctx) => {
    const id = event.params.id ?? "";
    return scimWrite(event, ctx, "scim.user.patch", { type: "user", id }, async () => {
      const result = await PatchScimUser(id, await ctx.patchOps(), ctx.baseUrl);
      return { ...result, targetId: result.userId };
    });
  });

export const DELETE: RequestHandler = (event) =>
  withScim(event, async (ctx) => {
    const id = event.params.id ?? "";
    return scimWrite(event, ctx, "scim.user.delete", { type: "user", id }, async () => {
      const result = await DeleteScimUser(id);
      return { ...result, targetId: result.userId };
    });
  });

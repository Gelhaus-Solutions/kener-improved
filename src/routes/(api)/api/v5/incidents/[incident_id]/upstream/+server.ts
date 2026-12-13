import { json, type RequestHandler } from "@sveltejs/kit";
import { CorrelateIncidentWithUpstream } from "$lib/server/upstream/correlate.js";

export const GET: RequestHandler = async ({ locals }) => {
  return json({ upstream: (await CorrelateIncidentWithUpstream(locals.incident!.id)) ?? [] });
};

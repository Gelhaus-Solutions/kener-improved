import { json, type RequestHandler } from "@sveltejs/kit";
import { DeleteIncidentLink, UpdateIncidentLink } from "$lib/server/incidents/links.js";
import { linkError, readLinkBody } from "$lib/server/api/v5/incidentLinks.js";

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
  const body = await readLinkBody(request);
  if (body instanceof Response) return body;
  try {
    return json({ link: await UpdateIncidentLink(locals.incident!.id, Number(params.link_id), body) });
  } catch (err) {
    return linkError(err);
  }
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
  try {
    await DeleteIncidentLink(locals.incident!.id, Number(params.link_id));
    return json({ message: `Link with id '${params.link_id}' deleted successfully` });
  } catch (err) {
    return linkError(err);
  }
};

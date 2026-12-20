import { json, type RequestHandler } from "@sveltejs/kit";
import { AddIncidentLink, GetIncidentLinks } from "$lib/server/incidents/links.js";
import { linkError, readLinkBody } from "$lib/server/api/v5/incidentLinks.js";

export const GET: RequestHandler = async ({ locals }) => {
  return json({ links: await GetIncidentLinks(locals.incident!.id) });
};

export const POST: RequestHandler = async ({ locals, request }) => {
  const body = await readLinkBody(request);
  if (body instanceof Response) return body;
  try {
    return json({ link: await AddIncidentLink(locals.incident!.id, body) }, { status: 201 });
  } catch (err) {
    return linkError(err);
  }
};

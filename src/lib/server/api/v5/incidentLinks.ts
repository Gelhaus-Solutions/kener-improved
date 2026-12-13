import { json } from "@sveltejs/kit";
import { IncidentLinkError } from "../../incidents/links.js";
import type { IncidentLinkInput } from "../../types/incidentLink.js";
import { apiError } from "./incidents.js";

// KENER-79. v5 incident links. v4 is frozen (see ./incidents.ts).

export async function readLinkBody(request: Request): Promise<IncidentLinkInput | Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(apiError("BAD_REQUEST", "Invalid JSON body"), { status: 400 });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return json(apiError("BAD_REQUEST", "The request body must be an object"), { status: 400 });
  }
  const { label, url, kind, is_public } = body as IncidentLinkInput;
  return { label, url, kind, is_public };
}

export function linkError(err: unknown): Response {
  if (err instanceof IncidentLinkError) {
    return json(apiError(err.status === 404 ? "NOT_FOUND" : "BAD_REQUEST", err.message), { status: err.status });
  }
  throw err;
}

import { json, type RequestHandler } from "@sveltejs/kit";
import { registeredDefinitions } from "$lib/server/manage/registry";
import { buildOpenApiDocument } from "$lib/server/api/v5/openapi";

export const GET: RequestHandler = () =>
  json(buildOpenApiDocument(registeredDefinitions(), process.env.KENER_BASE_PATH || ""));

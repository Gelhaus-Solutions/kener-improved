import { json } from "@sveltejs/kit";
import { UpstreamProviderError, type UpstreamProviderInput } from "../../upstream/providers.js";
import { apiError } from "./incidents.js";

// KENER-73. v5 upstream status providers. v4 is frozen (see ./incidents.ts).

export async function readProviderBody(request: Request): Promise<UpstreamProviderInput | Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(apiError("BAD_REQUEST", "Invalid JSON body"), { status: 400 });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return json(apiError("BAD_REQUEST", "The request body must be an object"), { status: 400 });
  }
  const { name, kind, feed_url, is_active } = body as UpstreamProviderInput;
  return { name, kind, feed_url, is_active };
}

export function providerError(err: unknown): Response {
  if (err instanceof UpstreamProviderError) {
    return json(apiError(err.status === 404 ? "NOT_FOUND" : "BAD_REQUEST", err.message), { status: err.status });
  }
  throw err;
}

import { json, type RequestHandler } from "@sveltejs/kit";
import { GetUpstreamProviders, SaveUpstreamProvider } from "$lib/server/upstream/providers.js";
import { providerError, readProviderBody } from "$lib/server/api/v5/upstream.js";

export const GET: RequestHandler = async () => {
  return json({ providers: await GetUpstreamProviders() });
};

export const POST: RequestHandler = async ({ request }) => {
  const body = await readProviderBody(request);
  if (body instanceof Response) return body;
  try {
    return json({ provider: await SaveUpstreamProvider(body) }, { status: 201 });
  } catch (err) {
    return providerError(err);
  }
};

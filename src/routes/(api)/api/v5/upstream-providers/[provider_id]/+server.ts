import { json, type RequestHandler } from "@sveltejs/kit";
import { DeleteUpstreamProvider, SaveUpstreamProvider } from "$lib/server/upstream/providers.js";
import { providerError, readProviderBody } from "$lib/server/api/v5/upstream.js";

export const PATCH: RequestHandler = async ({ params, request }) => {
  const body = await readProviderBody(request);
  if (body instanceof Response) return body;
  try {
    return json({ provider: await SaveUpstreamProvider(body, Number(params.provider_id)) });
  } catch (err) {
    return providerError(err);
  }
};

export const DELETE: RequestHandler = async ({ params }) => {
  try {
    await DeleteUpstreamProvider(Number(params.provider_id));
    return json({ message: `Upstream provider with id '${params.provider_id}' deleted successfully` });
  } catch (err) {
    return providerError(err);
  }
};

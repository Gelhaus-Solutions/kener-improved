import { redirect } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import serverResolve from "$lib/server/resolver.js";
import {
  AccessCookieOptions,
  NormaliseViewerEmail,
  PENDING_EMAIL_COOKIE,
  RequestViewerCode,
  SafeReturnPath,
  VIEWER_CODE_TTL_SECONDS,
} from "$lib/server/access/viewerAuth";

// KENER-63. Step one of viewer sign-in: email a code. The answer is the same
// whether or not the address belongs to a viewer.
export const POST: RequestHandler = async ({ request, cookies, getClientAddress }) => {
  const form = await request.formData();
  const email = String(form.get("email") ?? "");
  const back = SafeReturnPath(form.get("next")?.toString() ?? null, serverResolve("/"));
  let address: string | null = null;
  try {
    address = getClientAddress();
  } catch {
    address = null;
  }
  const { throttled } = await RequestViewerCode(email, address);
  const url = new URL(back, "http://local");
  url.searchParams.set("access", throttled ? "throttled" : "code-sent");
  // The address waits in a cookie for the code step, out of the URL and its logs.
  if (!throttled) {
    cookies.set(
      PENDING_EMAIL_COOKIE,
      NormaliseViewerEmail(email).slice(0, 255),
      AccessCookieOptions(VIEWER_CODE_TTL_SECONDS),
    );
  }
  throw redirect(303, `${url.pathname}${url.search}`);
};

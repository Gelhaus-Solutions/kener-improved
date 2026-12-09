import { redirect } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import serverResolve from "$lib/server/resolver.js";
import {
  AccessCookieOptions,
  PENDING_EMAIL_COOKIE,
  SafeReturnPath,
  VerifyViewerCode,
} from "$lib/server/access/viewerAuth";

// KENER-63. Step two of viewer sign-in: the emailed code opens a viewer session.
export const POST: RequestHandler = async ({ request, cookies, getClientAddress }) => {
  const form = await request.formData();
  const back = SafeReturnPath(form.get("next")?.toString() ?? null, serverResolve("/"));
  let ip: string | null = null;
  try {
    ip = getClientAddress();
  } catch {
    ip = null;
  }
  const email = String(form.get("email") ?? "") || (cookies.get(PENDING_EMAIL_COOKIE) ?? "");
  const result = await VerifyViewerCode(email, String(form.get("code") ?? ""), {
    ip,
    userAgent: request.headers.get("user-agent"),
  });
  if (!result.ok) {
    const url = new URL(back, "http://local");
    url.searchParams.set("access", result.reason === "throttled" ? "throttled" : "wrong-code");
    throw redirect(303, `${url.pathname}${url.search}`);
  }
  cookies.delete(PENDING_EMAIL_COOKIE, { path: AccessCookieOptions(0).path });
  cookies.set(result.cookie.name, result.cookie.value, AccessCookieOptions(result.cookie.maxAge));
  throw redirect(303, back);
};

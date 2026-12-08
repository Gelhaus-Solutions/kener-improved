import { redirect } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import serverResolve from "$lib/server/resolver.js";
import { AccessCookieOptions, SafeReturnPath, UnlockPage } from "$lib/server/access/viewerAuth";

// KENER-63. The page password form posts here and is sent back to the page,
// with `?access=` naming what went wrong when it did not open.
export const POST: RequestHandler = async ({ request, cookies, getClientAddress }) => {
  const form = await request.formData();
  const pagePath = String(form.get("page_path") ?? "");
  const back = SafeReturnPath(form.get("next")?.toString() ?? null, serverResolve(pagePath ? `/${pagePath}` : "/"));
  let address: string | null = null;
  try {
    address = getClientAddress();
  } catch {
    address = null;
  }
  const result = await UnlockPage(pagePath, String(form.get("password") ?? ""), address);
  if (!result.ok) throw redirect(303, withAccess(back, result.reason));
  cookies.set(result.cookie.name, result.cookie.value, AccessCookieOptions(result.cookie.maxAge));
  throw redirect(303, back);
};

function withAccess(path: string, value: string): string {
  const url = new URL(path, "http://local");
  url.searchParams.set("access", value);
  return `${url.pathname}${url.search}`;
}

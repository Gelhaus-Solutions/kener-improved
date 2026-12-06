import type { RequestHandler } from "./$types";
import { UnsubscribeByToken } from "$lib/server/subscribers/unsubscribe";

/**
 * One-click unsubscribe (RFC 8058).
 *
 * The link in a notification's `List-Unsubscribe` header. A mail client posts to
 * it with a form body of `List-Unsubscribe=One-Click` when somebody presses its
 * own unsubscribe button, so nothing is read from the body: the token in the URL
 * is the whole request.
 *
 * **POST only, on purpose.** A GET handler would be run by every link scanner and
 * mail preview that fetches URLs, and unsubscribe the whole list. A page for a
 * person who clicks a link in the mail body is a screen of its own.
 */
export const POST: RequestHandler = async ({ url }) => {
  const result = await UnsubscribeByToken(url.searchParams.get("t") ?? "");
  return new Response(result.success ? "Unsubscribed" : (result.error ?? "Not unsubscribed"), {
    status: result.success ? 200 : 400,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
};

import { redirect } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import serverResolve from "$lib/server/resolver.js";
import { ResolveViewer } from "$lib/server/access/readerAccess";
import { VIEWER_COOKIE } from "$lib/server/access/accessTokens";
import { AccessCookieOptions } from "$lib/server/access/viewerAuth";
import db from "$lib/server/db/db";

// KENER-63. Ends the viewer's session row, then drops the cookie.
export const POST: RequestHandler = async ({ cookies }) => {
  const now = Math.floor(Date.now() / 1000);
  const viewer = await ResolveViewer(cookies, now);
  if (viewer) await db.revokeViewerSession(viewer.sessionId, now);
  cookies.delete(VIEWER_COOKIE, { path: AccessCookieOptions(0).path });
  throw redirect(303, serverResolve("/"));
};

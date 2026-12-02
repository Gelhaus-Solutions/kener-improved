import type { RequestHandler } from "./$types";
import { RenderMaintenanceCalendar } from "$lib/server/maintenanceCalendar.js";

// D3. On a hostname bound to a page this is that page's calendar, as with /rss.xml.
export const GET: RequestHandler = ({ locals, request }) =>
  RenderMaintenanceCalendar({
    pagePath: locals.pagePath ?? null,
    requestHost: request.headers.get("host"),
    forwardedProto: request.headers.get("x-forwarded-proto"),
  });

import type { RequestHandler } from "./$types";
import { RenderMaintenanceCalendar } from "$lib/server/maintenanceCalendar.js";

// D3. One page's maintenance calendar.
export const GET: RequestHandler = ({ params, request }) =>
  RenderMaintenanceCalendar({
    pagePath: params.page_path,
    requestHost: request.headers.get("host"),
    forwardedProto: request.headers.get("x-forwarded-proto"),
  });

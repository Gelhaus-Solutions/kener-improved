import type { RequestHandler } from "./$types";
import { runApiAction } from "$lib/server/manage/pipeline";

// KENER-72. The dashboard's actions, called with an API key. Authorization,
// validation, audit and events are the dashboard's own: see runApiAction.
export const POST: RequestHandler = (event) => runApiAction(event, event.params.action);

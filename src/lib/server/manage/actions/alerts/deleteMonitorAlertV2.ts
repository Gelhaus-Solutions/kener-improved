import { DeleteMonitorAlertV2 } from "$lib/server/controllers/monitorAlertConfigController.js";
import db from "$lib/server/db/db";
import type { ActionDefinition, LegacyPayload } from "../../types.js";
import { mergeTargets, pagesOfAlert, pagesOfIncident } from "../../pageTargets.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "deleteMonitorAlertV2",
  pageTargets: async (data) =>
    mergeTargets(
      await pagesOfAlert(data.id),
      data.deleteIncident === true && data.incident_id ? await pagesOfIncident(data.incident_id) : [],
    ),
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    const deleteIncident = data.deleteIncident === true;
    // If deleteIncident is true, delete the incident first
    if (deleteIncident && data.incident_id) {
      await db.deleteIncident(data.incident_id);
    }
    resp = await DeleteMonitorAlertV2(data.id);
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

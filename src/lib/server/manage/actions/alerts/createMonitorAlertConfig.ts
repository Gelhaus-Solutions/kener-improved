import { CreateMonitorAlertConfig } from "$lib/server/controllers/monitorAlertConfigController.js";
import { MaskAlertConfigTriggerSecrets } from "$lib/server/controllers/triggerController.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";
import { pagesOfMonitors } from "../../pageTargets.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "createMonitorAlertConfig",
  pageTargets: (data) =>
    data.alert_for !== "SLO_BURN_RATE" && data.monitor_tags?.length ? pagesOfMonitors(data.monitor_tags) : "ALL",
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    resp = MaskAlertConfigTriggerSecrets(await CreateMonitorAlertConfig(data));
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

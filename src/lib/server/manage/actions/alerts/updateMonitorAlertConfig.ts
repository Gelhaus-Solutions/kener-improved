import { UpdateMonitorAlertConfig } from "$lib/server/controllers/monitorAlertConfigController.js";
import { MaskAlertConfigTriggerSecrets } from "$lib/server/controllers/triggerController.js";
import type { ActionDefinition, LegacyPayload } from "../../types.js";
import { mergeTargets, pagesOfAlertConfig, pagesOfMonitors } from "../../pageTargets.js";

/**
 * Transcribed from the inherited action chain; behaviour unchanged.
 */
export default {
  action: "updateMonitorAlertConfig",
  pageTargets: async (data) =>
    mergeTargets(
      await pagesOfAlertConfig(data.id),
      data.alert_for === "SLO_BURN_RATE" ? "ALL" : [],
      data.monitor_tags === undefined ? [] : await pagesOfMonitors(data.monitor_tags),
    ),
  handler: async (data: LegacyPayload) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    resp = MaskAlertConfigTriggerSecrets(await UpdateMonitorAlertConfig(data));
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

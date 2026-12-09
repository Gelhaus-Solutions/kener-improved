import { GetSiteDataByKey, InsertKeyValue } from "$lib/server/controllers/controller.js";
import { OIDC_SECRET_PURPOSE } from "$lib/server/controllers/oidcController.js";
import { sealIfPlain } from "$lib/server/crypto/secretBox.js";
import { IsInstanceSuperadmin } from "$lib/server/controllers/instanceController.js";
import { isInstanceScoped } from "$lib/server/controllers/siteDataScope.js";
import { IsMaskedString } from "$lib/server/tool.js";
import {
  SITE_DATA_KEY as LATENCY_THRESHOLD_KEY,
  invalidateLatencyThresholdCache,
} from "$lib/server/services/latencyThreshold.js";
import {
  SITE_DATA_KEY as DEPENDENCY_RECORDING_KEY,
  invalidateDependencyRecordingCache,
} from "$lib/server/services/dependencyEscalation.js";
import { ActionError } from "../../types.js";
import type { ActionContext, ActionDefinition, LegacyPayload } from "../../types.js";

async function storeSiteData(data: { [x: string]: any }, instanceAdmin: boolean) {
  for (const key in data) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      let element = data[key];
      if (key === "socialPreviewImage" && (element === null || element === undefined)) {
        element = "";
      }
      // If oidcSettings is saved without client_secret, or with the masked value
      // a read handed out, preserve the existing one. An explicit empty string
      // clears it. Restored here rather than in InsertKeyValue (upstream's
      // RestoreSiteDataSecret) because a mask must never reach `sealIfPlain`.
      if (key === "oidcSettings" && typeof element === "string") {
        try {
          const newSettings = JSON.parse(element);
          const secret = newSettings.client_secret;
          if (secret === undefined || (typeof secret === "string" && IsMaskedString(secret))) {
            const existing = await GetSiteDataByKey("oidcSettings");
            if (existing && typeof existing === "object") {
              // Already encrypted on the way in, so carrying it forward keeps it
              // encrypted; sealIfPlain below is a no-op for it.
              newSettings.client_secret = (existing as Record<string, unknown>).client_secret;
            }
          }
          // Encrypted before it reaches the database. This is the only write
          // path for the key, so sealing here is what makes "no plaintext
          // client secret in site_data" true rather than aspirational.
          if (typeof newSettings.client_secret === "string" && newSettings.client_secret.length > 0) {
            newSettings.client_secret = sealIfPlain(newSettings.client_secret, OIDC_SECRET_PURPOSE);
          }
          element = JSON.stringify(newSettings);
        } catch {
          // If parsing fails, proceed with the original value
        }
      }
      // Clears the OIDC config cache itself for oidcSettings (upstream #889).
      await InsertKeyValue(key, element, { instanceAdmin });

      // B5's threshold has its own 10-second per-process memo, because it is
      // read on every check of every monitor. `InvalidateSiteDataCache` inside
      // InsertKeyValue does not reach it, so without this the operator saves a
      // rule and watches the old one keep deciding for another ten seconds.
      if (key === LATENCY_THRESHOLD_KEY) {
        invalidateLatencyThresholdCache();
      }

      // C3c's recording switch memoises the same way, for the same reason.
      if (key === DEPENDENCY_RECORDING_KEY) {
        invalidateDependencyRecordingCache();
      }
    }
  }
  return { success: true };
}

/**
 * Transcribed from the inherited action chain; behaviour unchanged apart from
 * the instance-setting gate (KENER-33).
 */
export default {
  action: "storeSiteData",
  audit: { targetType: "site_data" },
  handler: async (data: LegacyPayload, ctx: ActionContext) => {
    // KENER-33. An instance-scoped key lands at org 0 and decides for every org,
    // so it needs the instance administrator, not this org's `settings.write`.
    // Checked for the whole payload before anything is written, so a refused
    // save changes nothing.
    const instanceAdmin = IsInstanceSuperadmin(ctx.user);
    if (!instanceAdmin && Object.keys(data ?? {}).some(isInstanceScoped)) {
      throw new ActionError(403, "Only the instance administrator can change instance settings");
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resp: any;
    resp = await storeSiteData(data, instanceAdmin);
    return resp;
  },
} satisfies ActionDefinition<LegacyPayload>;

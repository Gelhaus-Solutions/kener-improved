import db from "../../db/db.js";
import { GetAllSiteData } from "../../controllers/siteDataController.js";
import { siteDataToVariables } from "../../notification/notification_utils.js";
import { getSmsProvider } from "../../notification/sms/provider.js";
import { composeSms, maskPhone, SendSms } from "../../subscribers/sms.js";
import { renderVariables } from "./subscribers.js";
import { channelTargets } from "./subscriberChannel.js";
import type { DeliveryOptions, DeliveryResult, DeliveryTarget, EventConsumer, OutboxEvent } from "../types.js";

// Text message subscribers, as a consumer of the bus (E2).
//
// Live from birth like the webhook channel, and safe to be: with no provider
// registered nobody can have added a number, so `targets` resolves nobody; with
// no monthly cap set `SendSms` refuses every message and the row says why. The
// delivery log therefore shows a capped message as a failed delivery with a
// reason, rather than the message silently not existing.
//
// **The recipient's number never reaches the delivery row.** The request headers
// carry a masked number and the body is the text, which names the status page and
// an incident, not the person.

export const SUBSCRIBER_SMS_CONSUMER = "subscriber_sms";

export const subscriberSmsConsumer: EventConsumer = {
  name: SUBSCRIBER_SMS_CONSUMER,
  mode: "live",
  ordered: false,
  supportsDryRun: true,

  async targets(event: OutboxEvent): Promise<DeliveryTarget[]> {
    if (!getSmsProvider()) return [];
    return await channelTargets(event, "sms");
  },

  async deliver(event: OutboxEvent, target: DeliveryTarget, options?: DeliveryOptions): Promise<DeliveryResult> {
    const method = await db.getSubscriberMethodById(Number(target.target_id));
    if (!method) return { ok: false, error: `Subscriber method ${target.target_id} no longer exists`, permanent: true };
    if (method.status !== "ACTIVE") {
      return { ok: false, error: `The number is ${method.status.toLowerCase()}`, permanent: true };
    }

    const variables = await renderVariables(event);
    if (!variables) {
      return { ok: false, error: `Could not rebuild the notification for ${event.type}`, permanent: true };
    }

    const site = siteDataToVariables(await GetAllSiteData());
    const body = composeSms(site.site_name, variables.update_subject, variables.cta_url);
    const request = { request_headers: { to: maskPhone(method.method_value) }, request_body: body };

    if (options?.dryRun) return { ok: true, ...request, response_body: "Shadow: rendered, not sent" };

    const result = await SendSms(method.method_value, body, `${event.event_id}-${method.id}`);
    if (result.invalidNumber) {
      // A number that cannot receive is a dead channel, not a provider outage.
      await db.suspendMethod(method.id, "The number cannot receive text messages");
    }
    return {
      ok: result.ok,
      ...request,
      response_body: result.messageId ?? null,
      error: result.ok ? null : (result.error ?? "The text message was not sent"),
      permanent: result.permanent === true,
    };
  },
};

export default subscriberSmsConsumer;

import db from "../../db/db.js";
import { GetAllSiteData } from "../../controllers/siteDataController.js";
import { siteDataToVariables } from "../../notification/notification_utils.js";
import { buildSubscriberBody, openSubscriberSecret, postToSubscriber } from "../../notification/subscriber_webhook.js";
import { AUTO_DISABLE_AFTER_FAILURES } from "../../notification/webhook_delivery.js";
import { renderVariables } from "./subscribers.js";
import { channelTargets } from "./subscriberChannel.js";
import type { DeliveryOptions, DeliveryResult, DeliveryTarget, EventConsumer, OutboxEvent } from "../types.js";

// Public webhook subscribers, as a consumer of the bus (E2).
//
// A consumer of its own, and not a branch inside `subscribers`, for two reasons.
// `subscribers` is still crossing from shadow to live, with a legacy sender
// running beside it; a webhook channel has no legacy path to compare against and
// nothing to rehearse, so it is simply live. And a delivery row carries its
// consumer's name, so the delivery log can show, filter and retry a subscriber
// webhook apart from an operator one and from an email.
//
// Unordered, like every fan-out: one slow subscriber must not hold up another.

export const SUBSCRIBER_WEBHOOK_CONSUMER = "subscriber_webhook";

export const subscriberWebhookConsumer: EventConsumer = {
  name: SUBSCRIBER_WEBHOOK_CONSUMER,
  mode: "live",
  ordered: false,
  supportsDryRun: true,

  async targets(event: OutboxEvent): Promise<DeliveryTarget[]> {
    return await channelTargets(event, "webhook");
  },

  async deliver(event: OutboxEvent, target: DeliveryTarget, options?: DeliveryOptions): Promise<DeliveryResult> {
    const method = await db.getSubscriberMethodById(Number(target.target_id));
    if (!method) return { ok: false, error: `Subscriber method ${target.target_id} no longer exists`, permanent: true };
    if (method.status !== "ACTIVE") {
      return { ok: false, error: `The webhook is ${method.status.toLowerCase()}`, permanent: true };
    }

    const variables = await renderVariables(event);
    if (!variables) {
      return { ok: false, error: `Could not rebuild the notification for ${event.type}`, permanent: true };
    }

    const secret = openSubscriberSecret(method.secret_encrypted);
    if (!secret) {
      return {
        ok: false,
        error: "The webhook's signing secret could not be read; remove and add it again",
        permanent: true,
      };
    }

    const site = siteDataToVariables(await GetAllSiteData());
    const body = JSON.stringify({
      ...buildSubscriberBody(event, variables),
      site: { name: site.site_name, url: site.site_url },
    });

    if (options?.dryRun) {
      return { ok: true, request_body: body, response_body: "Shadow: rendered, not sent" };
    }

    const result = await postToSubscriber({
      url: method.method_value,
      secret,
      body,
      now: Math.floor(Date.now() / 1000),
      eventId: event.event_id,
      eventType: event.type,
      subscriptionId: method.id,
    });

    // A receiver that says 410 has said it never wants this again, so the channel
    // stops at once. Anything else switches it off only after a long run, long
    // enough that a weekend outage does not cost a subscriber their integration.
    const failures = await db.recordMethodDeliveryOutcome(method.id, result.ok);
    if (result.gone) {
      await db.suspendMethod(method.id, "The endpoint answered 410 Gone");
    } else if (!result.ok && failures >= AUTO_DISABLE_AFTER_FAILURES) {
      await db.suspendMethod(method.id, `Switched off after ${failures} failed deliveries in a row`);
    }

    return {
      ok: result.ok,
      response_code: result.status,
      response_body: result.body,
      error: result.error,
      permanent: result.permanent,
      request_headers: result.request_headers,
      request_body: result.request_body,
      duration_ms: result.duration_ms,
    };
  },
};

export default subscriberWebhookConsumer;

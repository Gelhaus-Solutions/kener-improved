import { ResolveRecipients } from "../../controllers/userSubscriptionsController.js";
import { isNotifiable, recipientQueryFor } from "./subscribers.js";
import type { SubscriptionMethodType } from "../../types/db.js";
import type { DeliveryTarget, OutboxEvent } from "../types.js";

// What the non-email subscriber channels share with each other and with the email
// consumer: which events notify at all, and who is subscribed to them.
//
// Reuses `subscribers.ts`'s gating and recipient query on purpose, and not a copy
// of them. A second implementation of "does this incident reach subscribers" is a
// second place for the answer to drift, and the failure is the silent one: an
// outage that reaches the webhook subscribers but not the email ones, or the
// reverse, with nothing on any screen to say why.

/** The delivery target of a subscriber method, whatever its channel. */
export function methodTarget(methodId: number): DeliveryTarget {
  return { target_type: "subscriber_method", target_id: String(methodId) };
}

/** The ACTIVE methods of one channel that this event reaches. */
export async function channelTargets(
  event: OutboxEvent,
  methodType: SubscriptionMethodType,
): Promise<DeliveryTarget[]> {
  if (!(await isNotifiable(event))) return [];
  const recipients = await ResolveRecipients({ ...(await recipientQueryFor(event)), method_type: methodType });
  return recipients.map((r) => methodTarget(r.subscriber_method_id));
}

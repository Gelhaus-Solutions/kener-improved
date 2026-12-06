import triggersConsumer from "./triggers.js";
import type { EventConsumer, OutboxEvent, DeliveryTarget, DeliveryResult, DeliveryOptions } from "../types.js";

// Alert triggers, as far as the delivery log is concerned.
//
// The same shape as `consumers/email.ts` and for the same two reasons.
//
// **It routes nothing.** `targets()` returns an empty list, so the relay never
// sends an event here.
//
// **It serves history, and stays registered for that reason.** The old inline
// sender is gone and no new rows are written under this name, but every row
// written before the cutover still carries it, and deregistering would turn each
// one's retry button into "no consumer registered as alert_trigger".

export const ALERT_TRIGGER_CONSUMER = "alert_trigger";

export const alertTriggerConsumer: EventConsumer = {
  name: ALERT_TRIGGER_CONSUMER,
  mode: "live",
  ordered: false,
  supportsDryRun: false,

  // See the file header: the relay must not route here.
  targets(): DeliveryTarget[] {
    return [];
  },

  /**
   * Replays one historical trigger send.
   *
   * Every row under this name was written by the removed inline sender, so all
   * of them predate the cutover. A retry here is the same call the `triggers`
   * consumer makes.
   *
   * Delegates to `triggers` rather than duplicating it. Rebuilding the alert,
   * the config and the variables is a dozen lines that would then have to stay
   * in step with the consumer that does it for real, and this is a retry path
   * that runs rarely enough that nobody would notice it drifting.
   */
  async deliver(event: OutboxEvent, target: DeliveryTarget, options?: DeliveryOptions): Promise<DeliveryResult> {
    return await triggersConsumer.deliver(event, target, options);
  },
};

export default alertTriggerConsumer;

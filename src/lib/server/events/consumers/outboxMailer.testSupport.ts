import type { Knex } from "knex";
import { vi } from "vitest";
import emailQueue from "../../queues/emailQueue.js";
import type { SubscriptionVariableMap } from "../../notification/types.js";
import type { OutboxEvent } from "../types.js";
import subscribersConsumer from "./subscribers.js";

/**
 * Runs the `subscribers` consumer over the events a test has written, the way
 * the relay and the dispatch worker do, and returns the mail it handed to
 * `emailQueue`.
 *
 * The test file mocks `emailQueue` (`vi.mock("$lib/server/queues/emailQueue", ...)`)
 * and the `subscription_update` template, and adds a subscriber with
 * `AdminAddSubscriber`. Everything between the event and the mock is real:
 * suppression, recipient resolution, the maintenance gates, rendering.
 */
export interface MailedJob {
  to: string;
  variables: SubscriptionVariableMap;
}

export function outboxMailer(knex: Knex) {
  let cursor = 0;

  const rows = async (): Promise<OutboxEvent[]> =>
    (await knex("event_outbox").where("id", ">", cursor).orderBy("id")).map(
      (row: Record<string, unknown>) => ({ ...row, suppress: Boolean(row.suppress) }) as unknown as OutboxEvent,
    );

  return {
    /** Forgets every event written so far, so the next `drain` sees only what follows. */
    async skipExisting(): Promise<void> {
      cursor = ((await knex("event_outbox").max({ id: "id" }).first()) as { id: number | null } | undefined)?.id ?? 0;
      vi.mocked(emailQueue.push).mockClear();
    },

    /** Delivers the events written since the last call and returns what was mailed. */
    async drain(): Promise<MailedJob[]> {
      const events = await rows();
      if (events.length > 0) cursor = events[events.length - 1].id;
      vi.mocked(emailQueue.push).mockClear();
      for (const event of events) {
        // The relay builds no delivery for a suppressed event.
        if (event.suppress) continue;
        for (const target of await subscribersConsumer.targets(event)) {
          const result = await subscribersConsumer.deliver(event, target);
          if (!result.ok) throw new Error(`${event.type} was not delivered: ${result.error}`);
        }
      }
      return vi.mocked(emailQueue.push).mock.calls.map(([job]) => ({
        to: (job as { toEmails: string[] }).toEmails[0],
        variables: (job as { variables: SubscriptionVariableMap }).variables,
      }));
    },
  };
}

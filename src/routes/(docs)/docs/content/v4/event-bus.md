---
title: Event Bus
description: Control what each outbound channel is allowed to send, and read the history of the notification cutover
---

Everything Kener sends out is driven by an internal event bus. A **consumer** turns those events into one kind of outbound message, and **Manage → Event Bus** decides what each consumer is allowed to do.

Changes take effect within ten seconds and need no restart, so a consumer that misbehaves can be pulled back immediately.

## Consumers {#consumers}

| Consumer        | What it does                                                                             |
| --------------- | ---------------------------------------------------------------------------------------- |
| `audit`         | Writes audit log entries, including for changes made through the API or by the scheduler |
| `webhook`       | Delivers [event webhooks](/docs/v4/event-webhooks) to your endpoints                     |
| `subscribers`   | Sends the emails to [status page subscribers](/docs/v4/subscriptions)                    |
| `triggers`      | Sends the notifications to your [alerting triggers](/docs/v4/alerting)                   |
| `email`         | Makes a subscriber email sent before the cutover retryable from the delivery log         |
| `alert_trigger` | Makes an alert notification sent before the cutover retryable from the delivery log      |

## Modes {#modes}

| Mode     | Sends? | Records                                                           |
| -------- | ------ | ----------------------------------------------------------------- |
| `off`    | No     | Nothing                                                           |
| `legacy` | No     | Who would have been notified                                      |
| `shadow` | No     | Who would have been notified, and the full message they would get |
| `live`   | Yes    | The delivery and its outcome                                      |

`off` and `legacy` differ in what they leave behind: `off` tells you nothing, `legacy` tells you what the consumer would have selected while risking nothing.

> [!NOTE]
> `subscribers` and `triggers` are the only senders of subscriber emails and alert notifications. They always run `live`, and their mode cannot be changed.

## Shadow diff {#shadow-diff}

The **Shadow diff** panel keeps the comparison made before the cutover: what each consumer would have sent against what the older path sent. Nothing new is added to it.

| Verdict          | Meaning                                                                      |
| ---------------- | ---------------------------------------------------------------------------- |
| `MATCH`          | The rehearsal and the real send agree                                        |
| `PRESENCE_ONLY`  | Both reached the same recipient; the existing path stores no body to compare |
| `MISSING_LIVE`   | The rehearsal would have notified someone the existing path did not          |
| `BODY_DIFFERS`   | Both reached the same recipient, but the message differs                     |
| `SHADOW_ERROR`   | The rehearsal could not work out what to send                                |
| `MISSING_SHADOW` | The existing path notified someone the rehearsal would have missed           |

> [!IMPORTANT]
> `MISSING_SHADOW` is the one verdict that means a message would be lost. Treat any occurrence as a blocker.

Use **Only show findings that would have blocked the cutover** to filter to `MISSING_SHADOW`, `SHADOW_ERROR` and `BODY_DIFFERS`. The counts cover the current page of events, not the whole history.

## Verify {#verify}

1. Post a comment on an incident, or let an alert fire.
2. Open **Manage → Delivery Log** and find the event. A delivery appears for each recipient.

See [Retries](/docs/v4/event-webhooks#retries) for a failed one.

## Permissions {#permissions}

| Permission       | Grants                                  |
| ---------------- | --------------------------------------- |
| `eventbus.read`  | Opening the screen and reading the diff |
| `eventbus.write` | Changing a consumer's mode              |

## Troubleshooting {#troubleshooting}

**A mode change did not take effect.** Modes are cached for ten seconds in each process. Wait, then refresh.

**A consumer shows a mode you did not set.** It has no stored setting and is using its built-in default. Saving any mode stores it.

**The diff is empty.** Nothing has happened yet that this consumer handles. `subscribers` reacts to incident comments and maintenance changes; `triggers` reacts to alerts firing and resolving.

**Trigger bodies show `$env.NAME` unsubstituted.** Deliberate. Environment secrets are never rendered into the delivery log.

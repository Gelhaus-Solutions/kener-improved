---
title: Subscription Channels
description: Notify subscribers by webhook or SMS, and how each is verified, limited and stopped
---

Besides email, a subscriber can receive incident and maintenance updates by **webhook** or **SMS**. Both are off until an operator enables them in **Manage → Subscriptions**. For a feed instead of a push, see [RSS](/docs/v4/rss-feed).

This is different from [event webhooks](/docs/v4/event-webhooks), which an operator configures for the whole instance and which carry the full event.

## Webhook subscribers {#webhook-subscribers}

A subscriber adds an HTTPS URL, up to three per subscriber. Kener checks the address with the same guard as event webhooks (no private or internal addresses) and refuses `{{...}}` markers, credentials in the URL and redirects.

### Handshake {#handshake}

Before a URL receives anything, Kener POSTs a signed `{"type":"subscription.verification","challenge":"..."}` and requires a 2xx answer that returns the challenge, as the JSON field `challenge` or as the bare body. This proves the URL belongs to someone who can read what Kener sends it. Handshakes are limited to six per subscriber per hour.

The signing secret is shown **once**, when the webhook is added. A subscriber can rotate it.

### Payload {#payload}

```json
{
    "id": "01J...",
    "type": "incident.updated",
    "event_class": "incidents",
    "occurred_at": 1788861599,
    "title": "Status updates",
    "subject": "Investigating API errors",
    "message_html": "<p>...</p>",
    "message_text": "...",
    "url": "https://status.example.com/",
    "state": "INVESTIGATING",
    "impact": null
}
```

The payload holds what the status page already shows, not the internal record. Headers: `Kener-Signature`, `Kener-Event-Id`, `Kener-Event-Type`, `Kener-Subscription-Id`.

### Verify the signature {#verify-the-signature}

`Kener-Signature` is `t=<timestamp>,v1=<hex>` where `v1` is `HMAC_SHA256(secret, "<t>.<raw body>")`, the same scheme as [event webhooks](/docs/v4/event-webhooks#verify-the-signature). Verify against the raw body.

### Failures and suspension {#failures-and-suspension}

- A 4xx answer (except 408 and 429) is permanent and is not retried.
- **410 Gone** suspends the webhook at once.
- 20 failed deliveries in a row suspend it.

A suspended webhook stays on the list. The subscriber switches it back on with `resumeWebhook`, which repeats the handshake.

## SMS {#sms}

SMS costs money for every message, so it sends nothing until all of this is true:

- **SMS** is enabled in **Manage → Subscriptions**.
- A provider adapter is registered. Kener ships the provider interface and **no provider**; see `src/lib/server/notification/sms/provider.ts`.
- `monthly_message_cap` is above 0. It is the spend cap for the whole organisation, and 0 or unset sends nothing.

| Setting               | Default | Meaning                                |
| --------------------- | ------- | -------------------------------------- |
| `monthly_message_cap` | 0       | Messages per month across the instance |
| `per_number_per_day`  | 5       | Messages per phone number per day      |

A number gets at most three verification codes a day, a code is valid for ten minutes and five wrong attempts burn it, and a subscriber can add two numbers. An unconfirmed number is deleted after a day. Numbers are counted by keyed hash, not stored for counting.

**STOP.** When the provider reports an opt-out, call `RecordSmsOptOut`: it deletes the number and suppresses it, like an email unsubscribe. Kener has no inbound SMS route, so the provider adapter owns receiving STOP.

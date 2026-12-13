---
title: Upstream Status
description: Follow the status pages of the services you depend on and get their incidents as events
---

Kener can poll the public status page of a dependency (GitHub, Stripe, Cloudflare and anything else on Atlassian Statuspage, or Google Cloud) and record the incidents it reports.

## Add a provider {#add-a-provider}

```bash
curl -X POST https://your-kener.com/api/v5/upstream-providers \
  -H "Authorization: Bearer $KENER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "GitHub", "feed_url": "https://www.githubstatus.com"}'
```

| Field       | Value                                                                                                                                                                                                   |
| :---------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`      | Required, up to 255 characters                                                                                                                                                                          |
| `feed_url`  | Required, `https://`. For `STATUSPAGE` a page URL gets `/api/v2/incidents.json` added; a `.json` URL is used as given                                                                                   |
| `kind`      | `STATUSPAGE` (default) or `GOOGLE_CLOUD`, whose `feed_url` is `https://status.cloud.google.com/incidents.json`. Google Cloud severities map to impacts: low is `minor`, medium `major`, high `critical` |
| `is_active` | `false` stops polling; defaults to `true`                                                                                                                                                               |

| Method   | Path                                       |
| :------- | :----------------------------------------- |
| `GET`    | `/api/v5/upstream-providers`               |
| `POST`   | `/api/v5/upstream-providers`               |
| `PATCH`  | `/api/v5/upstream-providers/{provider_id}` |
| `DELETE` | `/api/v5/upstream-providers/{provider_id}` |

Reads need `monitors.read`, writes `monitors.write`. `GET` returns each provider's open incidents, last poll time and last error.

## Polling {#polling}

Every five minutes, from the scheduler process. Kener sends the feed's ETag and Last-Modified back, does not follow redirects, gives up after ten seconds and refuses feeds that resolve to a private address (unless `KENER_ALLOW_PRIVATE_WEBHOOKS=true`). A failing feed is recorded in `last_error` and never affects your own page.

## Correlation {#correlation}

`GET /api/v5/incidents/{incident_id}/upstream` (`incidents.read`) lists upstream incidents that overlap one of your incidents or began up to 15 minutes before it. `offset_seconds` is positive when the upstream incident came first. Nothing is written to the incident.

## Events {#events}

`upstream.incident_opened` fires when a feed reports a new open incident; `upstream.incident_resolved` when it resolves. Incidents that were already over when first seen are recorded without an event. Subscribe through [event webhooks](/docs/v4/event-webhooks#event-types).

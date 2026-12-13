---
title: Maintenance Calendar
description: Subscribe a calendar to the maintenance schedule
---

Every status page publishes its maintenance schedule as an iCalendar feed that Google Calendar, Outlook and Apple Calendar can subscribe to.

## Feed URLs {#feed-urls}

| URL                             | Scope                                                                            |
| ------------------------------- | -------------------------------------------------------------------------------- |
| `/maintenances.ics`             | Default page (root), or the page bound to the domain. Honors `forceExclusivity`. |
| `/{page_path}/maintenances.ics` | A named status page: maintenances on that page's monitors, and global ones.      |

URLs respect `KENER_BASE_PATH`. Which maintenances appear follows the same visibility rules as the [RSS feed](/docs/v4/rss-feed#whats-in-the-feed). An unknown `page_path`, or no `siteURL`, returns `404`.

## What's in the feed {#whats-in-the-feed}

- One event per [maintenance event](/docs/v4/maintenances/events), from 90 days back to 365 days ahead, in UTC.
- Each event keeps its UID, so a changed window moves in the subscriber's calendar instead of appearing twice.
- A cancelled event, and every event of a paused (`INACTIVE`) maintenance, stays in the feed marked cancelled.
- Calendar apps refresh subscribed feeds on their own schedule, often every few hours. The feed is served with `Cache-Control: public, max-age=900` and asks for an hourly refresh.

## Verify the feed {#verify-the-feed}

```bash
curl -i https://status.example.com/maintenances.ics
```

You should see `200 OK`, `text/calendar`, and one `BEGIN:VEVENT` block per maintenance event.

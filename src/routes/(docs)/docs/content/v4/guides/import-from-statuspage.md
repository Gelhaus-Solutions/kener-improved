---
title: Import from Statuspage
description: Bring components, incident history and finished maintenance from an Atlassian Statuspage into one organisation
---

Run the importer on the server, against an exported file or the Statuspage API. It writes nothing until you pass `--apply`.

## Quick setup {#quick-setup}

From a saved file:

```bash
npm run import:statuspage -- export.json --org 1
npm run import:statuspage -- export.json --org 1 --apply
```

From the API. The key is read from the environment, never from an argument:

```bash
STATUSPAGE_API_KEY=... npm run import:statuspage -- --page-id <page id> --save export.json
```

`--save` keeps what was fetched, so a later run needs no key.

## Options {#options}

| Option                        | Meaning                                                                 |
| ----------------------------- | ----------------------------------------------------------------------- |
| `--org <id>`                  | The organisation to import into. Required when there is more than one.  |
| `--apply`                     | Write. Without it the run only prints the plan.                         |
| `--page-path`, `--page-title` | The Kener page the components are added to. An existing path is reused. |
| `--no-page`                   | Add no page.                                                            |

## What is imported {#what-is-imported}

| Statuspage                      | Kener                                                                        |
| ------------------------------- | ---------------------------------------------------------------------------- |
| Component                       | A monitor that computes nothing (`NONE`), added to the page                  |
| Component group                 | A `GROUP` monitor over its components (a group of one is not made)           |
| Resolved incident               | A closed, silent backfilled incident with its timeline and component impacts |
| Completed scheduled maintenance | A finished maintenance with its posts, mailed to nobody                      |

Nothing is mailed: backfilled incidents and imported maintenance notify no subscriber.

## What is not imported {#not-imported}

The report lists each of these by name, on a dry run and after an apply:

- Subscribers. They subscribed to another company's page.
- Open incidents and maintenance that has not finished. Create them in Kener.
- Incidents longer than 90 days, or naming only components missing from the export.
- Postmortem text, `only_show_if_degraded`, and a component's status at export time.

## Run it again {#rerun}

An import remembers each Statuspage id it wrote. Running it again skips those and writes only what is missing, so you can fix the report and repeat. A row you deleted in Kener is written again.

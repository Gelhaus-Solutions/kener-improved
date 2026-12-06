---
title: Configuration as Code
description: Declare monitors, groups and pages in a file, review the change, and apply it to Kener through its API
---

A file in Git holds the monitors, groups and pages of one organisation. `plan` shows what applying it would change, `apply` does it, `drift` shows what was edited behind the file's back. The dashboard keeps working for everything the file does not declare.

## The file {#file}

YAML or JSON. Fields have the names of the [monitors](/docs/v4/monitors) and pages API. A field the file leaves out is left alone on the live resource; `null` clears it.

```yaml
version: 1
monitors:
    - tag: web
      name: Web
      monitor_type: API
      type_data:
          url: https://example.com
          method: GET
groups:
    - tag: core
      name: Core services
      type_data:
          monitors:
              - { tag: web, weight: 0.5 }
              - { tag: db, weight: 0.5 }
pages:
    - page_path: "~home"
      page_title: Status
      page_header: Status
      monitors: [core, web]
```

- A group is a `GROUP` monitor with its members and weights in `type_data.monitors`.
- `page_path: "~home"` is the home page. It always exists, so the file adopts it rather than creating it.
- Page `monitors` is the whole ordered list.
- Unknown fields and tags that exist nowhere are refused before anything is sent.

## Run it {#run}

Create an API key with the monitors and pages read and write scopes. A key belongs to one organisation, so one file per organisation.

```bash
export KENER_URL=https://status.example.com
export KENER_API_KEY=...

node build/config.js plan  kener.yaml
node build/config.js apply kener.yaml
node build/config.js drift kener.yaml
```

From a source checkout use `npm run config -- plan kener.yaml`.

| Command | Does                                               | Exit                       |
| :------ | :------------------------------------------------- | :------------------------- |
| `plan`  | Prints the changes, sends nothing                  | 0 none, 2 changes, 1 error |
| `apply` | Sends them in order and stops at the first failure | 0 done, 1 error            |
| `drift` | Prints what differs from the last apply            | 0 none, 2 drift            |

`apply --dry-run` is `plan`. `--json` prints JSON without request bodies, which carry secrets. Applying twice changes nothing the second time.

## Who owns what {#ownership}

Every resource the file declares is marked `managed_by: config`. The dashboard refuses to edit or delete it and says where it is defined; change the file and apply again. Resources the file does not name stay with the dashboard.

- A live monitor or page with a declared tag or path is **taken over**. `plan` lists the differences first.
- `drift` reports a declared resource someone changed through the API or the database, and a resource the file no longer declares. `apply` puts the first back.
- A resource removed from the file is **kept**. `--prune` deletes it, a monitor's history with it. `--release` hands it back to the dashboard. The home page is never deleted.
- Secrets read back as `********`, so `plan` cannot compare them. Kener stores a hash of what was applied, and a changed secret in the file shows as `(secret values)`.
- Anything that sends `PATCH` or `DELETE` to the API can still change a declared resource; `drift` finds it.

## What the file does not cover {#not-covered}

Incidents, maintenances, subscribers, triggers, alert configurations and SLA targets, and per-organisation sign-in.

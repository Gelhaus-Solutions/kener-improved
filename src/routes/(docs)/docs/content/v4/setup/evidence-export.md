---
title: Evidence Export
description: Produce one signed archive of a period's uptime, incidents, maintenance and audit trail for an auditor
---

One command builds an archive for an organisation and a period. It holds the uptime attainment, the incident log with timelines and postmortems, maintenance, monitor changes and the audit trail, plus a cover that states the scope and what none of it shows.

## Export {#export}

```bash
node build/evidence.js export --org acme --from 2026-01-01 --to 2026-04-01 --out q1.tar.gz
```

`--from` is inclusive and `--to` exclusive, as dates (UTC midnight) or UTC seconds. The period may not exceed 400 days. The file is never overwritten.

| Option                        | Effect                                                               |
| :---------------------------- | :------------------------------------------------------------------- |
| `--org <slug or id>`          | Required when the instance has more than one organisation            |
| `--page <slug>`               | Limit to the components of one status page                           |
| `--scope-type`, `--scope-ref` | `ALL` (default), `PAGE`, `MONITOR` or `CATEGORY`, with its reference |
| `--grain 5m\|15m\|1h\|1d`     | Bucket size of `uptime-buckets.csv` (default `1d`)                   |
| `--count-maintenance`         | Count maintenance windows in attainment instead of excluding them    |
| `--degraded-as-down`          | Count degraded as down                                               |
| `--sign-key <file>`           | Ed25519 private key (PEM) to sign the manifest with                  |

From a source checkout, use `npm run evidence -- export ...`.

## Over the API {#api}

```bash
curl -H "Authorization: Bearer $KEY" -o q1.tar.gz \
  "https://status.example.com/api/v5/evidence?from=2026-01-01&to=2026-04-01"
```

The same parameters apply (`scope_type`, `scope_ref`, `grain`, `exclude_maintenance=0`, `degraded_counts_as_bad=1`). The key needs the `evidence.export` scope, which only the `admin` role has by default. A key with the `*` scope can use it too. It is separate from `reports.read` because the archive contains the audit trail. Every export is written to the audit trail.

## Signing {#signing}

Without a key the manifest carries SHA-256 hashes only: it shows the files were not changed after it was written, not who wrote it. To sign, create a key and keep it off the Kener host if you can:

```bash
openssl genpkey -algorithm ed25519 -out evidence.key
openssl pkey -in evidence.key -pubout -out evidence.pub
```

Pass `--sign-key evidence.key`, or set `KENER_EVIDENCE_SIGNING_KEY_FILE` to the key's path so the API signs too. Give the auditor `evidence.pub`.

## Verify {#verify}

```bash
node build/evidence.js verify q1.tar.gz --public-key evidence.pub
```

It checks every file against `manifest.json` and the signature against the key, and exits non-zero on any mismatch, missing or extra file, or truncated archive. Without `--public-key` only the hashes are checked.

The signature is plain Ed25519 over the bytes of `manifest.json`, so an auditor can check it without Kener. Decode `signature` from `manifest.sig` (base64) into `sig.bin`, then:

```bash
openssl pkeyutl -verify -pubin -inkey evidence.pub -rawin -in manifest.json -sigfile sig.bin
sha256sum -c <(jq -r '.files[] | "\(.sha256)  \(.path)"' manifest.json)
```

## Contents {#contents}

| File                                         | Holds                                                                |
| :------------------------------------------- | :------------------------------------------------------------------- |
| `cover.md`, `evidence.json`                  | Period, scope, terms, attainment and what the evidence does not show |
| `uptime-summary.csv`, `uptime-buckets.csv`   | Attainment per component, and every bucket behind it                 |
| `uptime-report.pdf`, `slo-targets.json`      | The uptime report for the period, and the SLO targets in scope       |
| `monitoring-gaps.csv`                        | Stretches with no usable samples, per component                      |
| `incidents.csv`, `incident-timeline.csv`     | The incident log with lifecycle times, source and every update       |
| `postmortems.json`, `incident-metrics.json`  | Root causes and action items, and detection and resolution figures   |
| `maintenance.csv`, `maintenance-updates.csv` | Maintenance occurrences overlapping the period, and their updates    |
| `monitors.csv`                               | Monitors as configured at export time                                |
| `audit-trail.csv`, `monitor-changes.csv`     | Every audit row of the organisation, and the monitor-related rows    |
| `manifest.json`, `manifest.sig`              | File list with SHA-256, and the detached signature                   |

The audit trail is unfiltered and includes IP addresses and user agents. Hand the archive only to people entitled to see them.

## What the cover says is missing {#limitations}

The cover lists, among others: a period end pulled back because rollups were not sealed, hours with no samples, monitors observed for only part of the period, maintenance excluded from attainment, incidents entered after the fact (`BACKFILL`) or declared by a person, an audit trail that starts after the period does (retention), and SLO attainment that covers each target's own window.

## Troubleshooting {#troubleshooting}

- **"Rollups are not available"**: the hourly rollups have not finished their backfill. Retry later.
- **"signing key must be Ed25519"**: generate the key with the command above.

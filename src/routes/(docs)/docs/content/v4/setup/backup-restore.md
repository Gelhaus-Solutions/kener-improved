---
title: Backup and Restore
description: What to back up so a Kener instance can be restored, how to restore it, and how to prove the backup works
---

A restore needs two things: the database, and the `KENER_SECRET_KEY` it was written with. Back up both, and keep them apart.

## What to back up {#what-to-back-up}

| What                          | Why                                                                                                                                  |
| :---------------------------- | :----------------------------------------------------------------------------------------------------------------------------------- |
| The database                  | Everything Kener knows: monitors and their history, incidents, maintenances, pages, users, subscribers, settings and uploaded images |
| `KENER_SECRET_KEY`            | Signs sessions, checks API keys and agent tokens, and encrypts the secrets Kener stores; see below                                   |
| `KENER_REPORT_DIR` (optional) | Generated report files. Without them their download links stop working; the reports can be generated again                           |

Redis needs no backup: it holds caches, live updates and jobs in flight. Kener registers its schedules again at startup, and event deliveries are kept in the database.

> [!IMPORTANT]
> A database restored with a different `KENER_SECRET_KEY` starts, but:
>
> - every user is signed out, and every API key, probe agent token and inbound alert token stops working;
> - webhook signing secrets and the OIDC client secret can no longer be read, so they must be set again;
> - users with two-factor sign-in cannot complete it.
>
> Store the key where you store other production secrets, not next to the database dump.

## Back up {#back-up}

**SQLite** (the default). `.backup` is safe while Kener runs:

```bash
docker exec kener sqlite3 /app/database/kener.sqlite.db ".backup '/app/database/backup.db'"
docker cp kener:/app/database/backup.db ./kener-$(date +%F).db
```

**PostgreSQL**:

```bash
pg_dump --format=custom --file=kener-$(date +%F).dump "$DATABASE_URL"
```

With `KENER_POSTGRES_RLS=true` and no `DATABASE_APP_URL`, use the form in [App role and row-level security](/docs/v4/setup/database-setup#postgresql-rls).

**MySQL / MariaDB**:

```bash
mysqldump --single-transaction --routines -h <host> -u <user> -p <database> > kener-$(date +%F).sql
```

## Restore {#restore}

1. Stop Kener.
2. Restore the database:
    - SQLite: copy the backup over `/app/database/kener.sqlite.db`.
    - PostgreSQL: `pg_restore --clean --if-exists --no-owner --dbname="$DATABASE_URL" kener-<date>.dump`
    - MySQL / MariaDB: `mysql -h <host> -u <user> -p <database> < kener-<date>.sql`
3. Set the same `KENER_SECRET_KEY` the backup was taken with.
4. Start the same Kener version, or a newer one: migrations run at startup. To go back to an older version, see [Upgrading and Rolling Back](/docs/v4/setup/upgrading).

## Export and import {#export-and-import}

An export is one file that the same or a newer Kener release imports. It is safe while Kener runs. A name ending in `.gz` is compressed.

```bash
docker exec kener node build/backup.js export /app/database/kener-$(date +%F).ndjson.gz
docker cp kener:/app/database/kener-$(date +%F).ndjson.gz .
```

| `--history`      | The export also carries                                                                                             |
| :--------------- | :------------------------------------------------------------------------------------------------------------------ |
| `none` (default) | Nothing more: monitors, pages, incidents, maintenances, users, subscribers, settings and images are always included |
| `rollups`        | The rolled-up history behind the status bars, uptime figures and reports                                            |
| `all`            | Raw monitor samples, and the audit, delivery and inbound alert logs                                                 |

Sign-in sessions are never exported. The rules for `KENER_SECRET_KEY` above apply to an export too.

To import, stop Kener, put the file in its volume and point `DATABASE_URL` at an empty database:

```bash
docker compose stop kener
docker compose run --rm kener node build/backup.js import /app/database/kener-<date>.ndjson.gz
docker compose start kener
```

The import migrates the database to the export's schema, writes the rows, then runs the newer migrations of this release. It refuses a database that already has users or a newer schema, and writes nothing from a file that is incomplete.

## Test the backup {#test-the-backup}

A backup that has never been restored is not yet a backup. Restore it into a scratch instance with its own database, Redis and the same key, then check that you can sign in (with two-factor sign-in, if you use it), that an API key works, and that the status page shows the history you expect.

> [!WARNING]
> A restored instance runs its monitors and sends notifications, webhooks and trigger alerts like the original. Run the test where it has no internet access, for example on a Docker network created with `docker network create --internal`.

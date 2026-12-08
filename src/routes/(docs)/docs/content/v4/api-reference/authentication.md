---
title: Authentication
description: Learn how to authenticate with the Kener API using API keys and Bearer tokens
---

Every `/api/v4` request needs an API key in the `Authorization` header.

## Create an API key {#creating-an-api-key}

1. Sign in at `/manage`.
2. Open **API Keys**.
3. Click **Create New API Key** and enter a name.
4. Copy the key. Kener shows it only once.

## Use an API key {#using-api-keys}

```bash
curl https://your-kener.com/api/v4/monitors \
  -H "Authorization: Bearer $KENER_API_KEY"
```

A `200` response means the key works. Keep the key in an environment variable or a secret store, not in code.

## What a key can do {#key-access}

A key's scopes are permission ids, the same ones a role grants in the dashboard (`incidents.read`, `monitors.write` and so on). A key without a scope a route needs gets HTTP `403`. A full-access key (`*`) can do everything; only someone holding every permission can create one.

> [!WARNING]
> A key with `monitors.write` can create monitors that send requests to any address the Kener server can reach. Treat every API key like a password.

API keys depend on [`KENER_SECRET_KEY`](/docs/v4/setup/environment-variables#kener-secret-key). If you change it, every existing key stops working, and you must create new keys.

## Run dashboard actions {#actions}

`POST /api/v5/actions/{action}` runs a dashboard action with the action's payload as the JSON body. It needs the permission the dashboard needs for that action, as a scope on the key.

```bash
curl -X POST https://your-kener.com/api/v5/actions/getIncidents \
  -H "Authorization: Bearer $KENER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"page": 1, "limit": 20, "filter": {"status": "OPEN"}}'
```

`GET /api/v5/openapi.json` lists every action a key can run and the permission each needs (`x-kener-permission`). Monitor, incident and maintenance actions are available; `x-kener-not-exposed` lists the rest. An action that is not available answers `404`.

Changes made this way appear in the audit log under the key's name.

## Deactivate or delete a key {#revoking-keys}

On the **API Keys** page, turn off a key's switch to deactivate it, or delete the key. Kener rejects a deactivated key until you turn it on again.

## Errors {#error-codes}

A missing, unknown, or deactivated key gets HTTP `401`:

```json
{
    "error": {
        "code": "UNAUTHORIZED",
        "message": "Invalid API key"
    }
}
```

A request with no `Bearer` header gets the message `Missing or invalid authorization header`.

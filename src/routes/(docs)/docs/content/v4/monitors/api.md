---
title: API Monitor
description: Monitor HTTP/HTTPS endpoints with custom methods, payloads, and eval logic
---

API monitors send HTTP requests and evaluate the response with JavaScript.

## Minimum setup {#minimum-setup}

1. Set `url`
2. Choose `method` (default `GET`)
3. Set `timeout` (default `10000` ms)
4. Save (optional: custom `eval` function)

## Configuration fields {#configuration-fields}

| Field                 | Type                                           | Default          | Notes                                                                                                                                                          |
| :-------------------- | :--------------------------------------------- | :--------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`                 | `string`                                       | -                | Required                                                                                                                                                       |
| `method`              | `GET\|POST\|PUT\|PATCH\|DELETE\|HEAD\|OPTIONS` | `GET`            |                                                                                                                                                                |
| `headers`             | `{ key, value }[]`                             | `[]`             | Optional custom headers                                                                                                                                        |
| `body`                | `string`                                       | `""`             | Sent for non-GET/HEAD methods                                                                                                                                  |
| `timeout`             | `number`                                       | `10000`          | Request timeout in ms                                                                                                                                          |
| `allowSelfSignedCert` | `boolean`                                      | `false`          | Disables TLS verify when true                                                                                                                                  |
| `proxy`               | `string`                                       | -                | Optional forward proxy, e.g. `http://user:$PROXY_PASS@proxy.internal:3128`; overrides the [environment proxy](/docs/v4/setup/environment-variables#http-proxy) |
| `http_version`        | `"1.1"\|"2"`                                   | `"1.1"`          | `"2"` forces HTTP/2 (h2c over `http://`). It connects directly: no proxy, and a redirect is returned rather than followed. HTTP/3 is not supported             |
| `tls_min_version`     | `"TLSv1.2"\|"TLSv1.3"`                         | -                | Lowest TLS version accepted                                                                                                                                    |
| `tls_max_version`     | `"TLSv1.2"\|"TLSv1.3"`                         | -                | Highest TLS version accepted; set both to pin one                                                                                                              |
| `client_cert`         | `string`                                       | -                | `$SECRET` reference to a PEM client certificate for mTLS; needs an `https://` URL                                                                              |
| `client_key`          | `string`                                       | -                | `$SECRET` reference to the certificate's PEM key. A pasted PEM is refused on save                                                                              |
| `steps`               | `step[]`                                       | `[]`             | Up to 5 requests that run first; see [Multi-step flows](#multi-step-flows)                                                                                     |
| `eval`                | `string` (JS function)                         | built-in default | Receives response details                                                                                                                                      |

> [!WARNING]
> Header, body, URL and proxy values support `$SECRET` env substitution. If the URL (or an `http://` proxy) is unencrypted, the substituted secrets are sent in cleartext: use `https://` unless the endpoint is on a trusted network.

## Multi-step flows {#multi-step-flows}

`steps` run in order before the monitored request, for a check that first signs in or fetches an id. Each step has `name`, `method`, `url`, optional `headers`, `body` and `timeout`, and `extract`: the values to keep.

```json
{
    "monitor_type": "API",
    "type_data": {
        "url": "https://api.example.com/orders",
        "method": "GET",
        "headers": [{ "key": "Authorization", "value": "Bearer {{token}}" }],
        "steps": [
            {
                "name": "login",
                "method": "POST",
                "url": "https://auth.example.com/token",
                "body": "{\"user\": \"probe\", \"password\": \"$PROBE_PASSWORD\"}",
                "extract": [{ "variable": "token", "from": "json", "path": "access_token" }]
            }
        ]
    }
}
```

An extraction reads one value from the step's response:

| `from`   | `path`                                                     |
| :------- | :--------------------------------------------------------- |
| `json`   | `access_token`, `data.items[0].id`                         |
| `header` | A header name, any casing                                  |
| `regex`  | A pattern: its first group, or the whole match without one |
| `status` | Not used                                                   |

- `{{name}}` works in the URL, headers and body of every later step and of the monitored request. A `{{...}}` no step defines stays as written.
- A step that times out, answers outside `2xx` and `3xx`, or lacks a value to extract ends the check as DOWN, with the step named in the error. The monitored request is not sent.
- The eval and the recorded latency are those of the monitored request.
- Proxy, TLS, redirect and self-signed settings apply to every request. Values are held for one check and never stored.
- An extracted value follows the same rule as a `$SECRET`: it is not sent over an unencrypted URL unless the monitor allows secrets over plaintext.

## Default eval behavior {#default-eval}

Built-in eval marks the monitor **UP** when:

- status code is `429`, or
- status code is in `2xx` or `3xx`

Otherwise it returns **DOWN**.

## Custom eval contract {#custom-eval-contract}

Your function receives:

- `statusCode`
- `responseTime`
- `responseRaw`
- `modules` (currently includes `cheerio`)

It must return:

```javascript
{ status: "UP" | "DEGRADED" | "DOWN" | "MAINTENANCE", latency: number }
```

Eval code runs in a [sandbox](/docs/v4/monitors/overview#eval-sandbox).

## Example {#example}

```json
{
    "monitor_type": "API",
    "type_data": {
        "url": "https://api.example.com/health",
        "method": "GET",
        "timeout": 10000
    }
}
```

## Troubleshooting {#troubleshooting}

- **Always DOWN**: verify URL/method/headers/body
- **TLS errors**: enable `allowSelfSignedCert` only for trusted self-signed endpoints
- **Eval errors**: simplify eval and validate return shape
- **`'fetch' is not defined`**: eval code has no Node.js or browser features; see the [sandbox](/docs/v4/monitors/overview#eval-sandbox)
- **`Failed to establish tunnel`**: the proxy refused the connection; see [proxy settings](/docs/v4/setup/environment-variables#http-proxy)

# Kener probe fleet Worker

A Cloudflare Worker that runs Kener's HTTP checks from several regions without
any probe infrastructure of your own. Kener sends it a signed batch of checks
addressed by region, it runs them from one Durable Object per region, and the
results come back in the same response.

Kener starts every exchange. The Worker has no schedule, no check list of its
own and no way to reach Kener, so Kener needs no inbound endpoint and does not
have to be reachable from the internet.

## What it can check

`API` monitors with the default eval: any 2xx or 3xx status, or 429, is up.
Everything else is **rejected**, and Kener checks that monitor some other way:

- other monitor types (a Worker speaks HTTP only: no ping, no DNS, no raw TCP)
- a custom eval
- self-signed certificates, a proxy, forced HTTP/2, pinned TLS versions, client
  certificates
- a `GET` or `HEAD` with a body

## What a result means

A fetch from inside a Durable Object leaves from Cloudflare's network in that
area, so a result says "reachable from Cloudflare in this area", not "reachable
from a consumer connection there". Placement is a hint: Cloudflare may put an
object in a neighbouring area (South America currently lands in eastern North
America), and the hint is read only when an object is first created.

Areas: `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `oc`, `afr`, `me`.

## Limits on the free plan

Checked against Cloudflare's documentation on 2026-12-06; limits move.

- Durable Objects must be SQLite-backed. `wrangler.toml` declares that.
- 50 external subrequests per invocation, one per check and one per redirect.
  The Worker gives each object invocation `CHECKS_PER_INVOCATION` checks (22) and
  a budget of 45 subrequests; a check that would exceed the budget is rejected,
  not reported down.
- 100,000 requests a day. One request per region per minute is 1,440 a day per
  region, so nine regions with up to 22 checks each fit comfortably; a larger
  list is split into more invocations per region.

## Deploying

Only you can do these steps. Nothing here needs a token in a file.

```bash
cd probe-worker
npm install
npx wrangler login
npx wrangler deploy
openssl rand -hex 32 | npx wrangler secret put KENER_FLEET_SECRET
```

The last command generates the shared key and stores it in the Worker without
printing it. Kener needs the same key; give it to Kener through its own secret
configuration, not a file in the repository.

Check it is up: `curl https://kener-probe-fleet.<your-subdomain>.workers.dev/healthz`
answers `ok`.

## Security

Every request carries `x-kener-fleet-timestamp` and `x-kener-fleet-signature`,
an HMAC-SHA256 over the timestamp and the body with the shared key. A request
more than 60 seconds off, unsigned or signed with another key is refused with a
plain 401 that does not say which. Responses are signed over the request's own
signature, so a captured response cannot answer another request.

The Worker fetches whatever URL a signed request names. Treat the key as the
authority to make Cloudflare send requests on your behalf, and rotate it with
`wrangler secret put` on both sides if it leaks.

import { randomBytes } from "node:crypto";
import striptags from "striptags";
import { checkWebhookUrl, redactHeaders, signPayload } from "./webhook_delivery.js";
import { describeError } from "./notification_utils.js";
import { open, seal } from "../crypto/secretBox.js";
import version from "../../version.js";
import type { SubscriptionVariableMap } from "./types.js";

// E2: the webhook a public subscriber registers for themselves.
//
// This is a sibling of the operator webhook sender, not a use of it. An operator
// endpoint is configured by somebody trusted, receives the full event envelope
// and may carry `{{ENV}}` substitutions in its URL and headers. A subscriber's
// URL is typed by a member of the public, so:
//
//   - **No `{{ENV}}` substitution, ever.** On the operator path it expands
//     environment variables into the URL, which on this path would be a way for
//     anyone to read the instance's secrets by naming one.
//   - **No custom headers.** Nothing a subscriber types is sent as a header.
//   - **A public payload, not the event.** The envelope carries what the status
//     page already shows (the title, the message, the link), not the serialised
//     aggregate with its internal fields.
//   - **HTTPS only**, unless the operator has opted into private addresses.
//
// It shares what is worth sharing: the address guard (`checkWebhookUrl`) and the
// signature scheme, so a receiver verifies a subscriber webhook exactly as it
// would an operator one.

/** The key a subscriber webhook's signing secret is sealed under. */
export const SUBSCRIBER_WEBHOOK_SECRET_PURPOSE = "subscriber-webhook-secret";

const MAX_CAPTURED_BODY = 2000;
const DELIVERY_TIMEOUT_MS = 10_000;
const CHALLENGE_TIMEOUT_MS = 5_000;
/** `method_value` is a varchar(500). */
export const MAX_WEBHOOK_URL_LENGTH = 500;

/** A fresh signing secret, shown to the subscriber once. */
export function newSubscriberSecret(): string {
  return `whsub_${randomBytes(24).toString("base64url")}`;
}

export function sealSubscriberSecret(secret: string): string {
  return seal(secret, SUBSCRIBER_WEBHOOK_SECRET_PURPOSE);
}

export function openSubscriberSecret(sealed: string | null): string | null {
  return sealed ? open(sealed, SUBSCRIBER_WEBHOOK_SECRET_PURPOSE) : null;
}

export interface UrlVerdict {
  ok: boolean;
  error: string | null;
}

/** Whether a subscriber may register this URL. */
export async function checkSubscriberUrl(raw: string): Promise<UrlVerdict> {
  const url = raw.trim();
  if (url.length === 0 || url.length > MAX_WEBHOOK_URL_LENGTH) {
    return { ok: false, error: `The URL must be 1 to ${MAX_WEBHOOK_URL_LENGTH} characters` };
  }
  if (/\{\{|\}\}/.test(url)) return { ok: false, error: "The URL must not contain template markers" };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: "The URL is not valid" };
  }
  if (parsed.username || parsed.password) return { ok: false, error: "The URL must not contain credentials" };
  if (parsed.protocol !== "https:" && process.env.KENER_ALLOW_PRIVATE_WEBHOOKS !== "true") {
    return { ok: false, error: "The URL must use https" };
  }
  const check = await checkWebhookUrl(url);
  return check.allowed ? { ok: true, error: null } : { ok: false, error: check.reason };
}

export interface SubscriberWebhookBody {
  id: string;
  type: string;
  event_class: string;
  occurred_at: number;
  title: string;
  subject: string;
  message_html: string;
  message_text: string;
  url: string;
  state: string | null;
  impact: string | null;
}

/** What a subscriber's endpoint receives: the public face of the event. */
export function buildSubscriberBody(
  event: { event_id: string; type: string; occurred_at: number },
  variables: SubscriptionVariableMap,
): SubscriberWebhookBody {
  return {
    id: event.event_id,
    type: event.type,
    event_class: variables.event_type,
    occurred_at: event.occurred_at,
    title: variables.title,
    subject: variables.update_subject,
    message_html: variables.update_text,
    message_text: striptags(variables.update_text).trim(),
    url: variables.cta_url,
    state: variables.update_state ?? null,
    impact: variables.incident_impact ? variables.incident_impact : null,
  };
}

export interface SubscriberPostResult {
  ok: boolean;
  status: number | null;
  body: string | null;
  error: string | null;
  /** Retrying cannot help. */
  permanent: boolean;
  /** 410 Gone: the receiver says it will never want this again. */
  gone: boolean;
  request_headers: Record<string, string> | null;
  request_body: string;
  duration_ms: number | null;
}

/** Posts a signed body to a subscriber's URL. Never throws. */
export async function postToSubscriber(args: {
  url: string;
  secret: string;
  body: string;
  now: number;
  eventId: string;
  eventType: string;
  subscriptionId: number;
  timeoutMs?: number;
}): Promise<SubscriberPostResult> {
  const sent = { request_body: args.body };
  const check = await checkSubscriberUrl(args.url);
  if (!check.ok) {
    // Permanent: the URL still points at the same place next time.
    return {
      ok: false,
      status: null,
      body: null,
      error: check.error,
      permanent: true,
      gone: false,
      request_headers: null,
      duration_ms: null,
      ...sent,
    };
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": `Kener/${version()}`,
    "kener-signature": signPayload(args.body, [args.secret], args.now),
    "kener-event-id": args.eventId,
    "kener-event-type": args.eventType,
    "kener-subscription-id": String(args.subscriptionId),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), args.timeoutMs ?? DELIVERY_TIMEOUT_MS);
  const startedAt = Date.now();
  try {
    const response = await fetch(args.url, {
      method: "POST",
      headers,
      body: args.body,
      signal: controller.signal,
      // A receiver that redirects is misconfigured, and following it would send a
      // signed body somewhere the subscriber never named.
      redirect: "manual",
    });
    const text = await response.text().catch(() => "");
    const body = text.length > MAX_CAPTURED_BODY ? text.slice(0, MAX_CAPTURED_BODY) : text;
    const common = {
      status: response.status,
      body,
      request_headers: redactHeaders(headers),
      duration_ms: Date.now() - startedAt,
      ...sent,
    };

    if (response.status >= 200 && response.status < 300) {
      return { ok: true, error: null, permanent: false, gone: false, ...common };
    }
    const permanent =
      response.status >= 300 && response.status < 500 && response.status !== 408 && response.status !== 429;
    return {
      ok: false,
      error: `Endpoint responded ${response.status}`,
      permanent,
      gone: response.status === 410,
      ...common,
    };
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      status: null,
      body: null,
      error: aborted ? "Timed out" : describeError(error),
      permanent: false,
      gone: false,
      request_headers: redactHeaders(headers),
      duration_ms: Date.now() - startedAt,
      ...sent,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The handshake: proves the URL belongs to somebody who can read what we send it.
 *
 * Posts a signed `subscription.verification` carrying a random challenge, and
 * requires the receiver to answer 2xx with the same challenge, either as the
 * JSON field `challenge` or as the bare body. Anyone can type any URL into a
 * form; only the owner of an endpoint that is written to answer this can make it
 * echo. Without it a stranger could point our delivery at a third party's
 * server, which is the abuse this exists to prevent.
 */
export async function challengeEndpoint(url: string, secret: string, now: number): Promise<UrlVerdict> {
  const challenge = randomBytes(24).toString("base64url");
  const body = JSON.stringify({ type: "subscription.verification", challenge });
  const result = await postToSubscriber({
    url,
    secret,
    body,
    now,
    eventId: `verify-${challenge.slice(0, 8)}`,
    eventType: "subscription.verification",
    subscriptionId: 0,
    timeoutMs: CHALLENGE_TIMEOUT_MS,
  });
  if (!result.ok) return { ok: false, error: result.error ?? "The endpoint did not accept the request" };

  const answered = (() => {
    const text = (result.body ?? "").trim();
    try {
      const parsed = JSON.parse(text) as { challenge?: unknown };
      if (parsed && typeof parsed === "object") return String(parsed.challenge ?? "");
    } catch {
      // Not JSON: the bare body is the answer.
    }
    return text;
  })();
  return answered === challenge
    ? { ok: true, error: null }
    : { ok: false, error: "The endpoint did not return the challenge" };
}

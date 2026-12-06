import { randomInt, timingSafeEqual } from "node:crypto";
import db from "../db/db.js";
import { GetSiteDataByKey } from "../controllers/siteDataController.js";
import { getSmsProvider, type SmsSendResult } from "../notification/sms/provider.js";
import { hashIdentifier } from "./identifiers.js";
import { EraseSubscriberMethod } from "./erasure.js";
import { Suppress } from "./suppression.js";
import type { SubscriberMethodRecord, SubscriptionsConfig } from "../types/db.js";

// E2: text messages to subscribers.
//
// SMS is the one channel with a price per message, set by whoever can make the
// instance send one, so the order of the checks is the design:
//
//   1. A provider must exist, and the operator must have switched the channel on.
//   2. The number must prove it receives texts (a code), before it is ever sent a
//      notification, so nobody can enrol a stranger's phone.
//   3. A per-number daily limit, so nobody can be spammed through us.
//   4. A monthly cap across the instance, which is **closed unless an operator
//      sets it**. A new install sends no text message until somebody has decided
//      how many it will pay for.
//
// Every message counts: the verification codes too, because they cost the same
// and are the cheapest way to run up a bill (type a number, press send, repeat).

export const VERIFICATION_TTL_SECONDS = 10 * 60;
export const MAX_VERIFICATION_ATTEMPTS = 5;
/** Texts per number per day, codes included, when the operator has not chosen. */
export const DEFAULT_PER_NUMBER_PER_DAY = 5;
/** Codes per number per day, whatever the daily limit above. */
export const MAX_CODES_PER_NUMBER_PER_DAY = 3;
/** Numbers one subscriber may hold. */
export const MAX_SMS_METHODS_PER_SUBSCRIBER = 2;
const MAX_BODY_LENGTH = 300;
export const OPT_OUT_LINE = " Reply STOP to opt out.";

/** E.164 or nothing. No country is guessed: a number without `+` is ambiguous. */
export function normalisePhone(raw: string): string | null {
  const cleaned = raw.trim().replace(/[\s().-]/g, "");
  return /^\+[1-9]\d{7,14}$/.test(cleaned) ? cleaned : null;
}

/** Enough to recognise the number, not enough to read it. */
export function maskPhone(phone: string): string {
  return phone.length <= 6 ? "***" : `${phone.slice(0, 3)}${"*".repeat(phone.length - 5)}${phone.slice(-2)}`;
}

/** A notification as a text: the site, the subject, the link, the opt-out line. */
export function composeSms(siteName: string, subject: string, url: string): string {
  const head = siteName ? `${siteName}: ` : "";
  const tail = ` ${url}${OPT_OUT_LINE}`;
  const room = MAX_BODY_LENGTH - head.length - tail.length;
  const trimmed = subject.length > room ? `${subject.slice(0, Math.max(0, room - 1)).trimEnd()}…` : subject;
  return `${head}${trimmed}${tail}`;
}

const day = (now: Date) => now.toISOString().slice(0, 10);
const month = (now: Date) => now.toISOString().slice(0, 7);

async function smsConfig(): Promise<NonNullable<NonNullable<SubscriptionsConfig["methods"]>["sms"]> | null> {
  const settings = (await GetSiteDataByKey("subscriptionsSettings")) as SubscriptionsConfig | null;
  const sms = settings?.enable ? settings.methods?.sms : undefined;
  return sms?.enabled ? sms : null;
}

/** Whether a subscriber can add a phone number at all. */
export async function SmsAvailable(): Promise<boolean> {
  return getSmsProvider() !== null && (await smsConfig()) !== null;
}

/**
 * Takes one message out of the monthly cap and the number's daily limit.
 *
 * `kind: "code"` also takes one from the number's daily code allowance. Reserved
 * before the send and released if the send fails, so the counters read what was
 * spent and not what was attempted.
 */
export async function ReserveSms(
  phone: string,
  kind: "code" | "notification",
  now = new Date(),
): Promise<{ ok: true; release: () => Promise<void> } | { ok: false; error: string }> {
  const config = await smsConfig();
  if (!config) return { ok: false, error: "Text messages are not enabled" };

  const number = `number:${hashIdentifier("sms-number", phone).slice(0, 32)}`;
  const taken: Array<[string, string]> = [];
  const release = async () => {
    for (const [period, subject] of taken) await db.releaseQuota(period, subject);
  };
  const take = async (period: string, subject: string, limit: number): Promise<boolean> => {
    if (!(await db.reserveQuota(period, subject, limit))) return false;
    taken.push([period, subject]);
    return true;
  };

  if (!(await take(month(now), "org", config.monthly_message_cap ?? 0))) {
    await release();
    return { ok: false, error: "The text message allowance is used up" };
  }
  if (!(await take(day(now), number, config.per_number_per_day ?? DEFAULT_PER_NUMBER_PER_DAY))) {
    await release();
    return { ok: false, error: "Too many text messages to this number today" };
  }
  if (kind === "code" && !(await take(day(now), `code:${number}`, MAX_CODES_PER_NUMBER_PER_DAY))) {
    await release();
    return { ok: false, error: "Too many verification codes for this number today" };
  }
  return { ok: true, release };
}

interface PendingMeta {
  code_hash: string;
  expires_at: number;
  attempts: number;
}

function readPending(method: SubscriberMethodRecord): PendingMeta | null {
  try {
    const parsed = JSON.parse(method.meta ?? "null") as PendingMeta | null;
    return parsed && typeof parsed.code_hash === "string" ? parsed : null;
  } catch {
    return null;
  }
}

const codeHash = (methodId: number, code: string) => hashIdentifier("sms-code", `${methodId}:${code}`);

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Sends a code to a number a subscriber wants to add.
 *
 * The method exists as PENDING from here until the code comes back, and a PENDING
 * method receives nothing: every recipient query filters on ACTIVE.
 */
export async function StartSmsVerification(
  subscriberUserId: number,
  rawPhone: string,
  siteName: string,
  now = new Date(),
): Promise<{ success: boolean; error?: string; method_id?: number }> {
  const provider = getSmsProvider();
  if (!provider || !(await smsConfig())) return { success: false, error: "Text messages are not available" };

  const phone = normalisePhone(rawPhone);
  if (!phone) return { success: false, error: "Enter the number with its country code, like +4915112345678" };

  const mine = (await db.getSubscriberMethodsByUserId(subscriberUserId)).filter((m) => m.method_type === "sms");
  let method = mine.find((m) => m.method_value === phone);
  if (method?.status === "ACTIVE") return { success: false, error: "This number is already added" };
  if (!method && mine.length >= MAX_SMS_METHODS_PER_SUBSCRIBER) {
    return { success: false, error: "You can add at most two phone numbers" };
  }

  const reservation = await ReserveSms(phone, "code", now);
  if (!reservation.ok) return { success: false, error: reservation.error };

  const code = String(randomInt(100000, 1000000));
  const stamp = Math.floor(now.getTime() / 1000);
  if (!method) {
    method = await db.createSubscriberMethod({
      subscriber_user_id: subscriberUserId,
      method_type: "sms",
      method_value: phone,
      status: "PENDING",
      source: "self",
    });
  }
  const meta: PendingMeta = {
    code_hash: codeHash(method.id, code),
    expires_at: stamp + VERIFICATION_TTL_SECONDS,
    attempts: 0,
  };
  await db.updateSubscriberMethod(method.id, { status: "PENDING", meta: JSON.stringify(meta) });

  const sent = await provider.send({
    to: phone,
    body: `${siteName ? `${siteName} ` : ""}code: ${code}. It expires in 10 minutes.`,
    reference: `verify-${method.id}-${stamp}`,
  });
  if (!sent.ok) {
    await reservation.release();
    if (mine.every((m) => m.id !== method!.id)) await EraseSubscriberMethod(method.id);
    return { success: false, error: "The text message could not be sent" };
  }
  return { success: true, method_id: method.id };
}

/** Checks the code. Five wrong guesses, or ten minutes, and the number has to start again. */
export async function ConfirmSmsVerification(
  subscriberUserId: number,
  methodId: number,
  code: string,
  now = new Date(),
): Promise<{ success: boolean; error?: string }> {
  const method = await db.getSubscriberMethodById(methodId);
  if (!method || method.subscriber_user_id !== subscriberUserId || method.method_type !== "sms") {
    return { success: false, error: "Number not found" };
  }
  if (method.status === "ACTIVE") return { success: true };
  const pending = method.status === "PENDING" ? readPending(method) : null;
  if (!pending) return { success: false, error: "Ask for a new code" };

  const stamp = Math.floor(now.getTime() / 1000);
  if (stamp > pending.expires_at) return { success: false, error: "The code has expired. Ask for a new one." };

  if (!sameHash(pending.code_hash, codeHash(method.id, String(code).trim()))) {
    const attempts = pending.attempts + 1;
    if (attempts >= MAX_VERIFICATION_ATTEMPTS) {
      // Burn the code: with an unlimited number of guesses a six-digit code is
      // a short walk, and the limit is the only thing that makes it a secret.
      await db.updateSubscriberMethod(method.id, { meta: null });
      return { success: false, error: "Too many wrong codes. Ask for a new one." };
    }
    await db.updateSubscriberMethod(method.id, { meta: JSON.stringify({ ...pending, attempts }) });
    return { success: false, error: "That code is not right" };
  }

  await db.updateSubscriberMethod(method.id, { status: "ACTIVE", meta: null, confirmed_at: new Date(now) });
  return { success: true };
}

/** Sends one notification text, inside the limits. */
export async function SendSms(
  phone: string,
  body: string,
  reference: string,
): Promise<SmsSendResult & { capped?: boolean }> {
  const provider = getSmsProvider();
  if (!provider) return { ok: false, error: "No SMS provider is configured", permanent: true };

  const reservation = await ReserveSms(phone, "notification");
  if (!reservation.ok) return { ok: false, error: reservation.error, permanent: true, capped: true };

  const result = await provider.send({ to: phone, body, reference });
  if (!result.ok) await reservation.release();
  return result;
}

/**
 * A recipient texted STOP. Deletes every method holding that number and records the no.
 *
 * Called from whichever provider adapter receives inbound messages; the adapter
 * owns parsing and authenticating the provider's callback, this owns what it
 * means.
 */
export async function RecordSmsOptOut(rawPhone: string): Promise<number> {
  const phone = normalisePhone(rawPhone);
  if (!phone) return 0;
  await Suppress("sms", phone, "stop");
  let count = 0;
  for (const method of await db.getSubscriberMethodsByValue("sms", phone)) {
    await EraseSubscriberMethod(method.id);
    count++;
  }
  return count;
}

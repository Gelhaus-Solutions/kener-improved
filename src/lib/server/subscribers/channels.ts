import db from "../db/db.js";
import { GetSiteDataByKey } from "../controllers/siteDataController.js";
import { VerifySubscriberToken } from "../controllers/userSubscriptionsController.js";
import {
  challengeEndpoint,
  checkSubscriberUrl,
  newSubscriberSecret,
  openSubscriberSecret,
  sealSubscriberSecret,
} from "../notification/subscriber_webhook.js";
import { describeAddress } from "./listing.js";
import { ConfirmSmsVerification, maskPhone, SmsAvailable, StartSmsVerification } from "./sms.js";
import { EraseSubscriber, EraseSubscriberMethod, ExportSubscriberData } from "./erasure.js";
import type { SubscriberMethodRecord, SubscriptionEventType, SubscriptionsConfig } from "../types/db.js";

// E2/E3: what a subscriber does to their own channels, authenticated by the token
// their confirmed email address earned.
//
// The person is the confirmed email address; a webhook or a phone number is
// another way to reach that person. So a channel is only ever added by somebody
// who has already proved a mailbox, which is what keeps a stranger from enrolling
// URLs and numbers anonymously, and what gives every channel an owner to delete.

export const MAX_WEBHOOKS_PER_SUBSCRIBER = 3;
/** Handshakes a subscriber may start per hour. Each one makes this server call a URL they typed. */
export const MAX_HANDSHAKES_PER_HOUR = 6;

type Fail = { success: false; error: string };

export interface ChannelView {
  method_id: number;
  channel: "email" | "webhook" | "sms";
  /** A webhook's origin or a masked number; never the secret part. */
  address: string;
  status: string;
  confirmed_at: unknown;
}

async function owner(token: string) {
  const verified = await VerifySubscriberToken(token);
  if (!verified.success || !verified.user || !verified.method) {
    return { fail: { success: false, error: verified.error ?? "Invalid token" } as Fail };
  }
  return { user: verified.user, method: verified.method };
}

async function settings(): Promise<SubscriptionsConfig | null> {
  return ((await GetSiteDataByKey("subscriptionsSettings")) as SubscriptionsConfig | null) ?? null;
}

async function owned(
  userId: number,
  methodId: number,
  type: "webhook" | "sms",
): Promise<SubscriberMethodRecord | null> {
  const method = await db.getSubscriberMethodById(Number(methodId));
  return method && method.subscriber_user_id === userId && method.method_type === type ? method : null;
}

/** Subscribes a new channel to what its owner asked for: everything, in the classes chosen. */
async function subscribeTo(
  userId: number,
  methodId: number,
  classes: { incidents?: boolean; maintenances?: boolean },
): Promise<void> {
  const chosen: SubscriptionEventType[] = [];
  if (classes.incidents !== false) chosen.push("incidents");
  if (classes.maintenances !== false) chosen.push("maintenances");
  for (const event_class of chosen) {
    await db.upsertScopedSubscription({
      subscriber_user_id: userId,
      subscriber_method_id: methodId,
      scope_type: "ALL",
      scope_id: "",
      event_class,
      min_severity: "ANY",
      status: "ACTIVE",
    });
  }
}

const hourOf = (now: Date) => now.toISOString().slice(0, 13);

/** Lists the caller's channels. */
export async function ListChannels(token: string): Promise<{ success: true; channels: ChannelView[] } | Fail> {
  const who = await owner(token);
  if (who.fail) return who.fail;
  const methods = await db.getSubscriberMethodsByUserId(who.user.id);
  return {
    success: true,
    channels: methods.map((m) => ({
      method_id: m.id,
      channel: m.method_type,
      address: m.method_type === "sms" ? maskPhone(m.method_value) : describeAddress(m.method_type, m.method_value),
      status: m.status,
      confirmed_at: m.confirmed_at,
    })),
  };
}

/**
 * Registers a webhook. It goes live only once the URL has answered the handshake.
 *
 * The signing secret is returned here and nowhere else: it is stored sealed and
 * can be replaced (`RotateWebhookSecret`) but not read back.
 */
export async function AddWebhook(
  token: string,
  url: string,
  classes: { incidents?: boolean; maintenances?: boolean } = {},
  now = new Date(),
): Promise<{ success: true; method_id: number; secret: string } | Fail> {
  const config = await settings();
  if (!config?.enable || config.methods?.webhooks?.enabled !== true) {
    return { success: false, error: "Webhook subscriptions are not enabled" };
  }
  const who = await owner(token);
  if (who.fail) return who.fail;

  const trimmed = url.trim();
  const verdict = await checkSubscriberUrl(trimmed);
  if (!verdict.ok) return { success: false, error: verdict.error ?? "The URL is not allowed" };

  const mine = (await db.getSubscriberMethodsByUserId(who.user.id)).filter((m) => m.method_type === "webhook");
  if (mine.some((m) => m.method_value === trimmed)) return { success: false, error: "This URL is already added" };
  if (mine.length >= MAX_WEBHOOKS_PER_SUBSCRIBER) {
    return { success: false, error: `You can add at most ${MAX_WEBHOOKS_PER_SUBSCRIBER} webhooks` };
  }

  // Reserved before the call and not given back: a handshake that fails still
  // made this server request a stranger's URL, and that is what is limited.
  if (!(await db.reserveQuota(hourOf(now), `handshake:${who.user.id}`, MAX_HANDSHAKES_PER_HOUR))) {
    return { success: false, error: "Too many attempts. Try again in an hour." };
  }

  const secret = newSubscriberSecret();
  const handshake = await challengeEndpoint(trimmed, secret, Math.floor(now.getTime() / 1000));
  if (!handshake.ok) return { success: false, error: handshake.error ?? "The endpoint did not confirm" };

  const method = await db.createSubscriberMethod({
    subscriber_user_id: who.user.id,
    method_type: "webhook",
    method_value: trimmed,
    status: "ACTIVE",
    confirmed_at: now,
    source: "self",
    secret_encrypted: sealSubscriberSecret(secret),
  });
  await subscribeTo(who.user.id, method.id, classes);
  return { success: true, method_id: method.id, secret };
}

/** Replaces a webhook's signing secret and returns the new one, once. */
export async function RotateWebhookSecret(
  token: string,
  methodId: number,
): Promise<{ success: true; secret: string } | Fail> {
  const who = await owner(token);
  if (who.fail) return who.fail;
  const method = await owned(who.user.id, methodId, "webhook");
  if (!method) return { success: false, error: "Webhook not found" };
  const secret = newSubscriberSecret();
  await db.updateSubscriberMethod(method.id, { secret_encrypted: sealSubscriberSecret(secret) });
  return { success: true, secret };
}

/** Switches a suspended webhook back on, after it answers the handshake again. */
export async function ResumeWebhook(
  token: string,
  methodId: number,
  now = new Date(),
): Promise<{ success: true } | Fail> {
  const who = await owner(token);
  if (who.fail) return who.fail;
  const method = await owned(who.user.id, methodId, "webhook");
  if (!method) return { success: false, error: "Webhook not found" };
  if (method.status === "ACTIVE") return { success: true };

  if (!(await db.reserveQuota(hourOf(now), `handshake:${who.user.id}`, MAX_HANDSHAKES_PER_HOUR))) {
    return { success: false, error: "Too many attempts. Try again in an hour." };
  }
  // The secret does not change: the subscriber's receiver still holds it.
  const secret = openSubscriberSecret(method.secret_encrypted);
  if (!secret) return { success: false, error: "The signing secret is gone. Remove the webhook and add it again." };
  const handshake = await challengeEndpoint(method.method_value, secret, Math.floor(now.getTime() / 1000));
  if (!handshake.ok) return { success: false, error: handshake.error ?? "The endpoint did not confirm" };
  await db.reactivateMethod(method.id);
  return { success: true };
}

/** Sends a code to a phone number. The number receives nothing else until the code is entered. */
export async function AddSms(token: string, phone: string): Promise<{ success: true; method_id: number } | Fail> {
  if (!(await SmsAvailable())) return { success: false, error: "Text messages are not available" };
  const who = await owner(token);
  if (who.fail) return who.fail;
  const site = await GetSiteDataByKey("siteName");
  const started = await StartSmsVerification(who.user.id, phone, typeof site === "string" ? site : "");
  return started.success && started.method_id !== undefined
    ? { success: true, method_id: started.method_id }
    : { success: false, error: started.error ?? "The code could not be sent" };
}

export async function ConfirmSms(
  token: string,
  methodId: number,
  code: string,
  classes: { incidents?: boolean; maintenances?: boolean } = {},
): Promise<{ success: true } | Fail> {
  const who = await owner(token);
  if (who.fail) return who.fail;
  const confirmed = await ConfirmSmsVerification(who.user.id, Number(methodId), code);
  if (!confirmed.success) return { success: false, error: confirmed.error ?? "The code is not right" };
  await subscribeTo(who.user.id, Number(methodId), classes);
  return { success: true };
}

/** Removes a webhook or a phone number. The email address that holds the token is removed by deleting the subscriber. */
export async function RemoveChannel(token: string, methodId: number): Promise<{ success: true } | Fail> {
  const who = await owner(token);
  if (who.fail) return who.fail;
  const method = await db.getSubscriberMethodById(Number(methodId));
  if (!method || method.subscriber_user_id !== who.user.id) return { success: false, error: "Channel not found" };
  if (method.method_type === "email")
    return { success: false, error: "Delete your subscription to remove your email address" };
  await EraseSubscriberMethod(method.id);
  return { success: true };
}

/** Everything held about the caller, as data. */
export async function ExportMyData(token: string): Promise<{ success: true; data: unknown } | Fail> {
  const who = await owner(token);
  if (who.fail) return who.fail;
  return { success: true, data: await ExportSubscriberData(who.user.email) };
}

/** Deletes the caller: every channel, every subscription, the record. */
export async function DeleteMyData(token: string): Promise<{ success: true } | Fail> {
  const who = await owner(token);
  if (who.fail) return who.fail;
  const erased = await EraseSubscriber(who.user.id);
  return erased.success ? { success: true } : { success: false, error: erased.error ?? "Could not delete" };
}

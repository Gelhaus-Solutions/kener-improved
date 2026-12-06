import db from "../db/db.js";

// E3: bounce handling for subscriber email.
//
// A subscriber list rots. People leave companies, mailboxes are deleted, and a
// sending domain that keeps mailing dead addresses is the one mailbox providers
// start to distrust. So an address that refuses mail leaves the delivery path
// instead of being retried for ever.
//
// **Only the recipient's mailbox counts.** A refused connection, a timeout or a
// "550 blocked by policy" says something about this instance or its sender
// reputation, not about the person, and acting on it would remove subscribers
// for our own outage. Those classify as `none`.

export type BounceKind = "hard" | "soft" | "none";

/** Soft bounces in a row, each from a different notification, before an address is given up on. */
export const SOFT_BOUNCE_LIMIT = 3;

/** A refusal about us (reputation, policy, spam filtering), not about the mailbox. */
const SENDER_SIDE =
  /\b5\.7\.\d+\b|spam|blacklist|blocklist|blocked|reputation|policy|denied by|relay(ing)? (access )?denied|rejected for policy|dmarc|spf|dkim/i;
/** A mailbox that does not exist. */
const NO_MAILBOX =
  /\b5\.1\.[1-6]\b|user unknown|unknown user|no such user|no such recipient|recipient (address )?rejected|recipient not found|invalid (recipient|address|mailbox)|mailbox (not found|unavailable|does not exist|disabled)|address (does not exist|not found|rejected)|does not exist|account (has been )?disabled|account does not exist/i;
/** A mailbox that exists and cannot take mail right now. */
const TEMPORARY = /\b4\.\d\.\d+\b|mailbox (is )?full|over quota|quota exceeded|try again later|temporar/i;

function field(error: unknown, key: string): unknown {
  return error && typeof error === "object" ? (error as Record<string, unknown>)[key] : undefined;
}

/** The text a refusal carries, wherever the transport put it. */
export function failureText(error: unknown): string {
  const parts = [field(error, "response"), field(error, "message")]
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim());
  return parts.join(" ").slice(0, 500);
}

/**
 * Reads a send failure as hard, soft or not about the recipient at all.
 *
 * Nodemailer puts the SMTP reply on `responseCode` and `response`; Resend only
 * has a message, so the text is matched too. A 4xx is always soft, because the
 * server itself says to try again; a 5xx is hard only when it names a missing
 * mailbox, since a bare 550 or 554 is as often a policy refusal as a dead
 * address.
 */
export function classifyEmailFailure(error: unknown): BounceKind {
  const code = Number(field(error, "responseCode"));
  const text = failureText(error);

  if (SENDER_SIDE.test(text)) return "none";
  if (Number.isFinite(code) && code >= 400 && code < 500) return "soft";
  if (code === 552) return "soft";
  if (NO_MAILBOX.test(text)) return "hard";
  if (Number.isFinite(code) && [550, 551, 553].includes(code) && text !== "") return "hard";
  if (TEMPORARY.test(text)) return "soft";
  return "none";
}

/**
 * Applies a failed send to the methods that hold this address.
 *
 * `final` is true on a job's last retry. A soft bounce is counted once per
 * notification, not once per attempt: one flaky mailbox on one update would
 * otherwise spend the whole allowance on a single event.
 */
export async function RecordEmailFailure(
  address: string,
  error: unknown,
  final: boolean,
): Promise<{ kind: BounceKind; bounced: number }> {
  const kind = classifyEmailFailure(error);
  if (kind === "none") return { kind, bounced: 0 };
  if (kind === "soft" && !final) return { kind, bounced: 0 };

  const reason = failureText(error) || (kind === "hard" ? "Mailbox does not exist" : "Mailbox could not take mail");
  let bounced = 0;
  for (const method of await db.getSubscriberMethodsByValue("email", address)) {
    if (method.status !== "ACTIVE") continue;
    if (kind === "hard") {
      await db.markMethodBounced(method.id, reason);
      bounced++;
      continue;
    }
    const count = await db.incrementMethodBounce(method.id, reason);
    if (count >= SOFT_BOUNCE_LIMIT) {
      await db.markMethodBounced(method.id, reason);
      bounced++;
    }
  }
  return { kind, bounced };
}

/** A delivery reached the mailbox, so earlier soft bounces no longer count against it. */
export async function RecordEmailSuccess(address: string): Promise<void> {
  for (const method of await db.getSubscriberMethodsByValue("email", address)) {
    if (method.bounce_count > 0) await db.resetMethodBounce(method.id);
  }
}

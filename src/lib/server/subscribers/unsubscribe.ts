import { timingSafeEqual } from "node:crypto";
import db from "../db/db.js";
import { hashIdentifier } from "./identifiers.js";
import { EraseSubscriberMethod } from "./erasure.js";
import { Suppress } from "./suppression.js";

// E3: unsubscribing without logging in.
//
// Every notification carries a way out that needs no account, because a person
// who cannot leave a list is a person who reports it as spam. The token is a
// keyed hash of the method id: unforgeable without the instance secret, and
// **it does not expire**, since the oldest mail in somebody's inbox has to work.
// It can do exactly one thing, which is remove the method it names, so a leaked
// one costs a subscriber their own subscription and nothing else.
//
// Unsubscribing is a delete, and what is kept is a hash on the suppression list
// (see the migration), so a later import cannot put the person back.

const sign = (methodId: number) => hashIdentifier("unsubscribe", String(methodId)).slice(0, 32);

export function UnsubscribeToken(methodId: number): string {
  return `${methodId}.${sign(methodId)}`;
}

function parse(token: string): number | null {
  const [id, signature] = String(token ?? "").split(".");
  const methodId = Number(id);
  if (!Number.isInteger(methodId) || methodId <= 0 || !signature) return null;
  const expected = Buffer.from(sign(methodId));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected) ? methodId : null;
}

/**
 * The mail headers that give a mail client its own unsubscribe button (RFC 8058).
 *
 * The URL is a POST endpoint, not a page: a mail client or a security scanner
 * that merely fetches a link must not unsubscribe anyone, so the one-click form
 * is a POST and a GET does nothing.
 */
export function UnsubscribeHeaders(siteUrl: string, methodId: number): Record<string, string> {
  const url = `${siteUrl}unsubscribe?t=${UnsubscribeToken(methodId)}`;
  return { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
}

/** Removes the method the token names. Idempotent: a second click on an old mail still says it worked. */
export async function UnsubscribeByToken(token: string): Promise<{ success: boolean; error?: string }> {
  const methodId = parse(token);
  if (methodId === null) return { success: false, error: "This unsubscribe link is not valid" };

  const method = await db.getSubscriberMethodById(methodId);
  if (!method) return { success: true };

  // The no is recorded first: if the delete then fails, the person is still on
  // the list but cannot be re-added, and a second click finishes the job. The
  // other order could delete them and lose the record that they objected.
  if (method.method_type === "email" || method.method_type === "sms") {
    await Suppress(method.method_type, method.method_value, method.method_type === "sms" ? "stop" : "unsubscribed");
  }
  const result = await EraseSubscriberMethod(methodId);
  return result.success ? { success: true } : { success: false, error: result.error };
}

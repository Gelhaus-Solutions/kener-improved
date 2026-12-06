import db from "../db/db.js";
import { hashIdentifier } from "./identifiers.js";

// E3: the addresses and numbers that said no. See the migration for why the
// record is a hash. Everything that could add a person without their asking
// (force-add, bulk import) asks here first.

export type SuppressionKind = "email" | "sms";

const hashOf = (kind: SuppressionKind, value: string) => hashIdentifier(`suppression-${kind}`, value);

export async function Suppress(kind: SuppressionKind, value: string, reason: "unsubscribed" | "stop"): Promise<void> {
  await db.addSuppression(kind, hashOf(kind, value), reason);
}

export async function IsSuppressed(kind: SuppressionKind, value: string): Promise<boolean> {
  return await db.isSuppressed(kind, hashOf(kind, value));
}

/** Somebody subscribed again for themselves, proving the mailbox is theirs: the old no no longer applies. */
export async function Unsuppress(kind: SuppressionKind, value: string): Promise<void> {
  await db.removeSuppression(kind, hashOf(kind, value));
}

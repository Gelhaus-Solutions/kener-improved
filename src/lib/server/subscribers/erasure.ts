import db from "../db/db.js";
import { ShapePersonalData, type PersonalDataExport } from "../privacy/personalData.js";
import type { PersonalDataRows } from "../db/repositories/privacy.js";

// E3: deleting a subscriber, and handing them their data.
//
// **A real delete, not a status flag.** The subscriber, their methods and every
// subscription go. **The delivery history stays, anonymised:** rows keep their
// status, timestamps, attempts and the event they belong to, which is what makes
// "this update reached 412 of 415 subscribers" still true after one of them
// asked to be forgotten. What leaves is anything that names the person: the
// stored request (the rendered mail or webhook body), and the address or URL
// wherever an error or a response quotes it. That is the policy; it is written
// here and not left to whoever reads the repository method.

export interface EraseResult {
  success: boolean;
  error?: string;
  /** Delivery rows whose recipient was scrubbed. */
  anonymised_deliveries?: number;
  /** Methods removed, so the caller can audit a count instead of an address. */
  methods_erased?: number;
}

/**
 * Deletes one method, and its subscriber if it was their last.
 *
 * One transaction: a failure half way must not leave a subscriber whose
 * deliveries are scrubbed and whose address is still on the list, or the reverse.
 */
export async function EraseSubscriberMethod(methodId: number): Promise<EraseResult> {
  const method = await db.getSubscriberMethodById(methodId);
  if (!method) return { success: false, error: "Subscriber not found" };

  return await db.withTransaction(async () => {
    const user = await db.getSubscriberUserById(method.subscriber_user_id);
    const anonymised = await db.anonymiseSubscriberDeliveries(
      [method.id],
      [method.method_value, ...(user ? [user.email] : [])],
    );
    await db.eraseSubscriberMethods([method.id]);

    const remaining = await db.getSubscriberMethodsByUserId(method.subscriber_user_id);
    if (remaining.length === 0) await db.deleteSubscriberUser(method.subscriber_user_id);

    return { success: true, anonymised_deliveries: anonymised, methods_erased: 1 };
  });
}

/** Deletes the person: every method they have, and the subscriber record itself. */
export async function EraseSubscriber(subscriberUserId: number): Promise<EraseResult> {
  const user = await db.getSubscriberUserById(subscriberUserId);
  if (!user) return { success: false, error: "Subscriber not found" };

  return await db.withTransaction(async () => {
    const methods = await db.getSubscriberMethodsByUserId(user.id);
    const anonymised = await db.anonymiseSubscriberDeliveries(
      methods.map((m) => m.id),
      [user.email, ...methods.map((m) => m.method_value)],
    );
    await db.eraseSubscriberMethods(methods.map((m) => m.id));
    await db.deleteSubscriberUser(user.id);
    return { success: true, anonymised_deliveries: anonymised, methods_erased: methods.length };
  });
}

/**
 * Everything this organisation holds about one subscriber, for the subscriber.
 *
 * Shaped by the instance export so the two cannot drift, with the account half
 * left empty: the same address can also belong to an administrator, and a public
 * subscriber must never be handed an account's sessions or audit trail.
 */
export async function ExportSubscriberData(email: string): Promise<PersonalDataExport["subscriptions"]> {
  const held = await db.getSubscriberExportRows(email);
  const rows: PersonalDataRows = {
    users: [],
    orgMemberships: [],
    roles: [],
    sessions: [],
    totp: [],
    recoveryCodes: [],
    apiKeys: [],
    invitations: [],
    auditByUser: [],
    auditAboutUser: [],
    incidentsAcknowledged: [],
    ...held,
  };
  return ShapePersonalData(email, rows, Math.floor(Date.now() / 1000)).subscriptions;
}

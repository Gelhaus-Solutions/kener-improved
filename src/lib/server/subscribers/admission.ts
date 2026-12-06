import db from "../db/db.js";
import { GetAllSiteData } from "../controllers/siteDataController.js";
import { GetGeneralEmailTemplateById } from "../controllers/generalTemplateController.js";
import { siteDataToVariables } from "../notification/notification_utils.js";
import emailQueue from "../queues/emailQueue.js";
import { ValidateEmail } from "../tool.js";
import { EraseSubscriberMethod } from "./erasure.js";
import { IsSuppressed } from "./suppression.js";
import { UnsubscribeHeaders } from "./unsubscribe.js";

// E3: putting somebody on the list who did not put themselves there.
//
// This is the feature most able to do harm. An operator adding people who did not
// ask turns a status page into a spam source, and under GDPR is unlawful without a
// basis. So the default is an invitation, and a person is on the list only when
// they confirm:
//
//   invite (default)  The address is held PENDING and receives nothing. One mail
//                     says who added them and asks them to subscribe at the page.
//                     Proving the mailbox there, the way anybody subscribes, is
//                     the confirmation, and activates what the operator chose.
//                     Unconfirmed after INVITE_EXPIRY_DAYS, it is deleted.
//   basis             The address is ACTIVE at once, and only with a stated lawful
//                     basis, recorded with who added them and when. Every
//                     notification still carries the unsubscribe header.
//
// Either way an address that unsubscribed is refused, and `source`, `added_by` and
// `lawful_basis` stay on the record, so "how did this person get on the list" has
// an answer.

export const INVITE_EXPIRY_DAYS = 30;
/** A phone number that never confirmed is not worth keeping a day. */
export const PENDING_CODE_EXPIRY_DAYS = 1;
/** Rows one import will take. Each is a mail to a stranger in invite mode. */
export const MAX_IMPORT_ROWS = 1000;
export const LAWFUL_BASES = ["consent_recorded", "contract", "legitimate_interest"] as const;
export type LawfulBasis = (typeof LAWFUL_BASES)[number];

export interface AdmitOptions {
  incidents: boolean;
  maintenances: boolean;
  /** Present: add as active under this basis. Absent: invite. */
  lawful_basis?: LawfulBasis;
  /** Who is doing it, as the audit log labels them. */
  added_by: string;
  source: "admin" | "import";
}

export type AdmitStatus = "invited" | "added" | "exists" | "suppressed" | "invalid";

export function isLawfulBasis(value: unknown): value is LawfulBasis {
  return typeof value === "string" && (LAWFUL_BASES as readonly string[]).includes(value);
}

async function sendInvitation(email: string, methodId: number): Promise<void> {
  const template = await GetGeneralEmailTemplateById("subscription_update");
  if (!template) throw new Error("Subscription email template not found");
  const site = siteDataToVariables(await GetAllSiteData());
  await emailQueue.push({
    toEmails: [email],
    templateHtmlBody: template.template_html_body || "",
    templateSubject: template.template_subject || "Event Update",
    templateTextBody: template.template_text_body || "",
    variables: {
      ...site,
      title: `${site.site_name} status updates`,
      update_subject: `Confirm your subscription to ${site.site_name} status updates`,
      update_text: `<p>An administrator of ${site.site_name} added this address to its status updates. Nothing will be sent until you confirm. To start receiving incident and maintenance updates, subscribe with this address on the status page. If you do not want them, ignore this message and the address will be removed.</p>`,
      update_id: `invite-${methodId}`,
      event_type: "incidents",
      cta_url: site.site_url,
      cta_text: "Confirm your subscription",
    },
    headers: UnsubscribeHeaders(site.site_url, methodId),
  });
}

/** Adds one address, or says why not. Never throws for a bad address. */
export async function AdmitSubscriber(
  rawEmail: string,
  options: AdmitOptions,
): Promise<{ status: AdmitStatus; method_id?: number }> {
  const email = String(rawEmail ?? "")
    .toLowerCase()
    .trim();
  if (!ValidateEmail(email)) return { status: "invalid" };
  if (await IsSuppressed("email", email)) return { status: "suppressed" };

  const existingUser = await db.getSubscriberUserByEmail(email);
  const existing = existingUser
    ? await db.getSubscriberMethodByUserAndType(existingUser.id, "email", email)
    : undefined;
  // Whatever state it is in, an address that is already here is not touched: an
  // operator must not be able to revive a bounced address, or make a pending one
  // active, by adding it again.
  if (existing) return { status: "exists", method_id: existing.id };

  const active = options.lawful_basis !== undefined;
  const user = existingUser ?? (await db.createSubscriberUser({ email, status: active ? "ACTIVE" : "PENDING" }));
  if (existingUser && active && existingUser.status !== "ACTIVE") {
    await db.updateSubscriberUser(existingUser.id, { status: "ACTIVE" });
  }

  const method = await db.createSubscriberMethod({
    subscriber_user_id: user.id,
    method_type: "email",
    method_value: email,
    status: active ? "ACTIVE" : "PENDING",
    source: options.source,
    lawful_basis: options.lawful_basis ?? null,
    added_by: options.added_by,
  });

  for (const event_type of ["incidents", "maintenances"] as const) {
    if (!options[event_type]) continue;
    await db.createUserSubscriptionV2({
      subscriber_user_id: user.id,
      subscriber_method_id: method.id,
      event_type,
      status: "ACTIVE",
    });
  }

  if (!active) await sendInvitation(email, method.id);
  return { status: active ? "added" : "invited", method_id: method.id };
}

export interface ImportSummary {
  total: number;
  counts: Record<AdmitStatus, number>;
  /** Per address, so the operator can see which were skipped and why. */
  rows: Array<{ email: string; status: AdmitStatus }>;
}

/** The addresses in a pasted list or a CSV: the `email` column when there is a header, otherwise every cell that holds an `@`. */
export function parseEmailList(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return [];
  const cells = (line: string) => line.split(/[,;\t]/).map((c) => c.trim().replace(/^"|"$/g, ""));
  const header = cells(lines[0]).map((c) => c.toLowerCase());
  const column = header.indexOf("email");
  const found =
    column >= 0
      ? lines.slice(1).map((l) => cells(l)[column] ?? "")
      : lines.flatMap((l) => cells(l).filter((c) => c.includes("@")));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of found) {
    const email = raw.toLowerCase().trim();
    if (email === "" || seen.has(email)) continue;
    seen.add(email);
    out.push(email);
  }
  return out;
}

export async function ImportSubscribers(emails: string[], options: AdmitOptions): Promise<ImportSummary> {
  if (emails.length > MAX_IMPORT_ROWS) {
    throw new Error(`An import takes at most ${MAX_IMPORT_ROWS} addresses; this one has ${emails.length}`);
  }
  const counts: Record<AdmitStatus, number> = { invited: 0, added: 0, exists: 0, suppressed: 0, invalid: 0 };
  const rows: ImportSummary["rows"] = [];
  for (const email of emails) {
    const { status } = await AdmitSubscriber(email, options);
    counts[status]++;
    rows.push({ email, status });
  }
  return { total: emails.length, counts, rows };
}

/** Deletes invitations nobody accepted and phone numbers nobody confirmed. */
export async function PurgeUnconfirmed(now = new Date()): Promise<number> {
  const day = 24 * 60 * 60 * 1000;
  const ids = await db.getStalePendingMethodIds(
    new Date(now.getTime() - INVITE_EXPIRY_DAYS * day),
    new Date(now.getTime() - PENDING_CODE_EXPIRY_DAYS * day),
  );
  let removed = 0;
  for (const id of ids) {
    if ((await EraseSubscriberMethod(id)).success) removed++;
  }
  return removed;
}

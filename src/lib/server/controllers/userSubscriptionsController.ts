import db from "$lib/server/db/db.js";
import { INCIDENT_SEVERITIES, isIncidentSeverity } from "$lib/server/incidents/impact.js";
import type {
  UserSubscriptionRecord,
  UserSubscriptionRecordInsert,
  UserSubscriptionFilter,
  SubscriptionMethodType,
  SubscriptionEventType,
  SubscriberSummary,
  UserSubscriptionV2Record,
  SubscriberUserRecord,
  SubscriberMethodRecord,
  DbTimestamp,
} from "$lib/server/types/db.js";

// ============ V2 Admin Functions ============

/**
 * Get subscribers by method type with pagination (for admin) - V2 version
 */
export async function GetSubscribersByMethod(
  method: SubscriptionMethodType,
  page: number = 1,
  limit: number = 25,
): Promise<{
  subscribers: Array<{
    id: number;
    subscriber_send: string;
    subscriber_type: string;
    subscriber_status: string;
    created_at: DbTimestamp;
    subscription_count: number;
    event_types: SubscriptionEventType[];
  }>;
  total: number;
  totalPages: number;
  page: number;
  limit: number;
}> {
  // Use V2 tables
  const rawSubscribers = await db.getSubscribersByMethodTypeV2(method, page, limit);
  const total = await db.getMethodsCountByType(method);
  const totalPages = Math.ceil(total / limit);

  // Map to expected format for compatibility with existing UI
  const subscribers = rawSubscribers.map((s) => ({
    id: s.method_id, // Use method_id as ID since that's what we need for details page
    subscriber_send: s.method_value,
    subscriber_type: method,
    subscriber_status: s.status,
    created_at: s.created_at,
    subscription_count: s.subscription_count,
    event_types: s.event_types,
  }));

  return {
    subscribers,
    total,
    totalPages,
    page,
    limit,
  };
}

/**
 * Get subscriber counts by method (for admin dashboard) - V2 version
 */
export async function GetSubscriberCountsByMethod(): Promise<{
  email: number;
}> {
  const [email] = await Promise.all([db.getMethodsCountByType("email")]);

  return { email };
}

/**
 * Get subscriber details by method ID - V2 version
 */
export async function GetSubscriberWithSubscriptionsV2(methodId: number): Promise<{
  user: SubscriberUserRecord;
  method: SubscriberMethodRecord;
  subscriptions: UserSubscriptionV2Record[];
} | null> {
  return await db.getSubscriberDetailsByMethodId(methodId);
}

// ============ Legacy Functions (still using old tables for backward compatibility) ============

/**
 * Delete a subscription - V2 version
 */
export async function DeleteUserSubscription(id: number): Promise<{ success: boolean; error?: string }> {
  await db.deleteUserSubscriptionV2(id);
  return { success: true };
}

/**
 * Update subscription status - V2 version
 */
export async function UpdateUserSubscriptionStatus(
  id: number,
  status: "ACTIVE" | "INACTIVE",
): Promise<{ success: boolean; error?: string }> {
  await db.updateUserSubscriptionV2(id, { status });
  return { success: true };
}

/**
 * Format event type for display
 */
export function FormatEventType(eventType: SubscriptionEventType): string {
  switch (eventType) {
    case "incidents":
      return "Incident Updates";
    case "maintenances":
      return "Maintenance Updates";
    default:
      return eventType;
  }
}

// ============ Admin Subscriber Management Functions ============

export interface AdminSubscriberRecord {
  user_id: number;
  method_id: number;
  email: string;
  incidents_enabled: boolean;
  maintenances_enabled: boolean;
  incidents_subscription_id: number | null;
  maintenances_subscription_id: number | null;
  created_at: DbTimestamp;
}

/**
 * Get paginated list of subscribers for admin view
 */
export async function GetAdminSubscribersPaginated(
  page: number = 1,
  limit: number = 10,
): Promise<{
  subscribers: AdminSubscriberRecord[];
  total: number;
  totalPages: number;
  page: number;
  limit: number;
}> {
  // Get all active subscriber users with email methods
  const result = await db.getSubscribersByMethodTypeV2("email", page, limit);
  const total = await db.getMethodsCountByType("email");
  const totalPages = Math.ceil(total / limit);

  // Transform to admin record format with subscription statuses
  const subscribers: AdminSubscriberRecord[] = [];

  for (const item of result) {
    // Get subscriptions for this method
    const subscriptions = await db.getUserSubscriptionsV2({
      subscriber_method_id: item.method_id,
    });

    const incidentsSub = subscriptions.find((s) => s.event_type === "incidents");
    const maintenancesSub = subscriptions.find((s) => s.event_type === "maintenances");

    subscribers.push({
      user_id: item.id,
      method_id: item.method_id,
      email: item.email,
      incidents_enabled: incidentsSub?.status === "ACTIVE",
      maintenances_enabled: maintenancesSub?.status === "ACTIVE",
      incidents_subscription_id: incidentsSub?.id || null,
      maintenances_subscription_id: maintenancesSub?.id || null,
      created_at: item.created_at,
    });
  }

  return {
    subscribers,
    total,
    totalPages,
    page,
    limit,
  };
}

/**
 * Admin: Update a subscription's status
 */
export async function AdminUpdateSubscriptionStatus(
  methodId: number,
  eventType: SubscriptionEventType,
  enabled: boolean,
): Promise<{ success: boolean; error?: string }> {
  // Get method details to get user_id
  const methodDetails = await db.getSubscriberMethodById(methodId);
  if (!methodDetails) {
    return { success: false, error: "Method not found" };
  }

  // Get existing subscription
  const subs = await db.getUserSubscriptionsV2({
    subscriber_method_id: methodId,
    event_type: eventType,
  });

  if (enabled) {
    // Enable subscription
    if (subs.length === 0) {
      // Create new subscription
      await db.createUserSubscriptionV2({
        subscriber_user_id: methodDetails.subscriber_user_id,
        subscriber_method_id: methodId,
        event_type: eventType,
        status: "ACTIVE",
      });
    } else if (subs[0].status !== "ACTIVE") {
      // Reactivate existing
      await db.updateUserSubscriptionV2(subs[0].id, { status: "ACTIVE" });
    }
  } else {
    // Disable subscription
    if (subs.length > 0 && subs[0].status === "ACTIVE") {
      await db.updateUserSubscriptionV2(subs[0].id, { status: "INACTIVE" });
    }
  }

  return { success: true };
}

/**
 * Admin: Delete a subscriber completely (method, subscriptions, and the user if it was their last).
 *
 * Delivery history stays, anonymised; see `subscribers/erasure.ts`.
 */
export async function AdminDeleteSubscriber(methodId: number): Promise<{ success: boolean; error?: string }> {
  return await EraseSubscriberMethod(methodId);
}

/**
 * Admin: Add a new subscriber with specified subscriptions
 */
export async function AdminAddSubscriber(
  email: string,
  incidents: boolean,
  maintenances: boolean,
): Promise<{ success: boolean; error?: string; subscriber?: AdminSubscriberRecord }> {
  if (!ValidateEmail(email)) {
    return { success: false, error: "Invalid email address" };
  }

  const normalizedEmail = email.toLowerCase().trim();

  // Check if user already exists
  let user = await db.getSubscriberUserByEmail(normalizedEmail);
  if (!user) {
    // Create new user
    user = await db.createSubscriberUser({
      email: normalizedEmail,
      status: "ACTIVE",
    });
  } else if (user.status !== "ACTIVE") {
    // Activate existing user
    await db.updateSubscriberUser(user.id, { status: "ACTIVE" });
  }

  // Check if email method exists
  let method = await db.getSubscriberMethodByUserAndType(user.id, "email", normalizedEmail);
  if (!method) {
    method = await db.createSubscriberMethod({
      subscriber_user_id: user.id,
      method_type: "email",
      method_value: normalizedEmail,
      status: "ACTIVE",
    });
  } else if (method.status !== "ACTIVE") {
    await db.updateSubscriberMethod(method.id, { status: "ACTIVE" });
  }

  // Create/update subscriptions
  let incidentsSub = null;
  let maintenancesSub = null;

  if (incidents) {
    const existing = await db.getUserSubscriptionsV2({
      subscriber_method_id: method.id,
      event_type: "incidents",
    });
    if (existing.length === 0) {
      incidentsSub = await db.createUserSubscriptionV2({
        subscriber_user_id: user.id,
        subscriber_method_id: method.id,
        event_type: "incidents",
        status: "ACTIVE",
      });
    } else {
      await db.updateUserSubscriptionV2(existing[0].id, { status: "ACTIVE" });
      incidentsSub = existing[0];
    }
  }

  if (maintenances) {
    const existing = await db.getUserSubscriptionsV2({
      subscriber_method_id: method.id,
      event_type: "maintenances",
    });
    if (existing.length === 0) {
      maintenancesSub = await db.createUserSubscriptionV2({
        subscriber_user_id: user.id,
        subscriber_method_id: method.id,
        event_type: "maintenances",
        status: "ACTIVE",
      });
    } else {
      await db.updateUserSubscriptionV2(existing[0].id, { status: "ACTIVE" });
      maintenancesSub = existing[0];
    }
  }

  return {
    success: true,
    subscriber: {
      user_id: user.id,
      method_id: method.id,
      email: normalizedEmail,
      incidents_enabled: incidents,
      maintenances_enabled: maintenances,
      incidents_subscription_id: incidentsSub?.id || null,
      maintenances_subscription_id: maintenancesSub?.id || null,
      created_at: method.created_at,
    },
  };
}

/**
 * Get active email addresses for a given event type
 * Used for sending notification emails to subscribers
 */
export async function GetActiveEmailsForEventType(eventType: SubscriptionEventType): Promise<string[]> {
  return (await GetActiveEmailMethodsForEventType(eventType)).map((m) => m.email);
}

/** One deliverable email address, with the identifiers a delivery row needs. */
export interface ActiveEmailMethod {
  subscriber_user_id: number;
  subscriber_method_id: number;
  email: string;
}

/**
 * The same recipients as `GetActiveEmailsForEventType`, but keeping the ids.
 *
 * The bare `string[]` that function returns is a real blocker rather than a
 * style preference: without `subscriber_method_id` there is no stable identity
 * for a recipient, so a per-recipient delivery row has nothing to key on and a
 * per-recipient unsubscribe token cannot be minted. Two subscribers can also
 * share an address, and deduplicating by string silently drops one of them.
 *
 * This is the minimal version. E1 rewrites the subscription query properly; the
 * old function is kept and now delegates here, so nothing that calls it changes.
 */
export async function GetActiveEmailMethodsForEventType(
  eventType: SubscriptionEventType,
): Promise<ActiveEmailMethod[]> {
  const subscribers = await db.getSubscribersForEvent(eventType);

  const seen = new Set<number>();
  const methods: ActiveEmailMethod[] = [];
  for (const s of subscribers) {
    if (s.method.method_type !== "email") continue;
    // Deduplicated by method, not by address: one method is one delivery.
    if (seen.has(s.method.id)) continue;
    seen.add(s.method.id);
    methods.push({
      subscriber_user_id: s.user.id,
      subscriber_method_id: s.method.id,
      email: s.method.method_value,
    });
  }
  return methods;
}

/**
 * Severity values a subscription floor of `min` will admit.
 *
 * Expressed as "which floors accept this event" rather than "which events clear
 * this floor" because that is the direction the query needs: the event's
 * severity is known and the floors are rows.
 */
function acceptableFloorsFor(severity: string | null | undefined): string[] {
  const rank = INCIDENT_SEVERITIES.indexOf((severity ?? "NONE") as (typeof INCIDENT_SEVERITIES)[number]);
  const eventRank = rank === -1 ? 0 : rank;
  // ANY always accepts. Every floor at or below the event's severity accepts.
  return ["ANY", ...INCIDENT_SEVERITIES.filter((_value: string, i: number) => i <= eventRank)];
}

/** What one notification needs to know to find its recipients. */
export interface RecipientQuery {
  /** `incidents` or `maintenances`. */
  event_class: SubscriptionEventType;
  /** The monitor tags this event touches. */
  component_tags?: string[];
  /** The incident's severity. Ignored for maintenances. */
  severity?: string | null;
  /** True for an incident marked global. */
  is_global?: boolean;
  /** The channel to resolve for. Email when absent. */
  method_type?: SubscriptionMethodType;
}

/**
 * The recipients of one event, honouring scope, severity and channel (E1).
 *
 * Replaces `GetActiveEmailsForEventType` as the delivery path's entry point.
 * Returns method records rather than addresses, which is what makes a
 * per-recipient delivery row and a per-recipient unsubscribe token possible at
 * all - two subscribers can share an address, and a bare `string[]` cannot tell
 * them apart.
 *
 * **Maintenances skip the severity filter entirely.** They have no severity, and
 * `MAINTENANCE` ranks below `MINOR` in the incident vocabulary, so ranking them
 * together would mean a customer who set a floor of MINOR silently stopped
 * hearing about scheduled work. A severity floor is not a maintenance opt-out.
 */
export async function ResolveRecipients(query: RecipientQuery): Promise<ActiveEmailMethod[]> {
  const componentTags = query.component_tags ?? [];
  const isGlobal = query.is_global === true;

  // Only needed for PAGE-scoped matching, and only when scope matters at all.
  const pageIds = isGlobal || componentTags.length === 0 ? [] : await db.getPageIdsForMonitorTags(componentTags);

  return await db.getRecipientsForScopedEvent({
    event_class: query.event_class,
    component_tags: componentTags,
    page_ids: pageIds,
    acceptable_min_severities: query.event_class === "incidents" ? acceptableFloorsFor(query.severity) : null,
    is_global: isGlobal,
    method_type: query.method_type,
  });
}

// ============ Public Subscription Functions ============

import { GenerateTokenWithExpiry, VerifyToken } from "./commonController.js";
import { EraseSubscriberMethod } from "../subscribers/erasure.js";
import { Unsuppress } from "../subscribers/suppression.js";
import { GenerateRandomNumber, ValidateEmail, GetNowTimestampUTC } from "../tool.js";
import sendEmail from "../notification/email_notification.js";
import { GetAllSiteData } from "./controller.js";
import { siteDataToVariables } from "../notification/notification_utils.js";
import { GetGeneralEmailTemplateById } from "./generalTemplateController.js";

interface SubscriberTokenPayload {
  subscriber_user_id: number;
  subscriber_method_id: number;
  email: string;
  type: "subscriber";
}

/**
 * Verify subscriber token and return subscriber info
 */
export async function VerifySubscriberToken(token: string): Promise<{
  success: boolean;
  error?: string;
  user?: SubscriberUserRecord;
  method?: SubscriberMethodRecord;
  subscriptions?: { incidents: boolean; maintenances: boolean };
}> {
  const decoded = await VerifyToken(token);
  if (!decoded || (decoded as unknown as SubscriberTokenPayload).type !== "subscriber") {
    return { success: false, error: "Invalid or expired token" };
  }

  const payload = decoded as unknown as SubscriberTokenPayload;
  const user = await db.getSubscriberUserById(payload.subscriber_user_id);
  if (!user || user.status !== "ACTIVE") {
    return { success: false, error: "User not found or inactive" };
  }

  const method = await db.getSubscriberMethodById(payload.subscriber_method_id);
  if (!method || method.status !== "ACTIVE") {
    return { success: false, error: "Subscription method not found or inactive" };
  }

  // Get subscriptions
  const allSubs = await db.getUserSubscriptionsV2({
    subscriber_user_id: user.id,
    subscriber_method_id: method.id,
  });

  const subscriptions = {
    incidents: allSubs.some((s) => s.event_type === "incidents" && s.status === "ACTIVE"),
    maintenances: allSubs.some((s) => s.event_type === "maintenances" && s.status === "ACTIVE"),
  };

  return { success: true, user, method, subscriptions };
}

/**
 * Verifies the token and, when `methodId` is given, targets that channel instead.
 *
 * The token is minted for the email method a person confirmed. A webhook or a
 * phone number they add later is another method of the same subscriber, and
 * everything that edits a subscription has to be able to address it. Ownership is
 * checked here, once: a token for one subscriber must never reach another's
 * channel by guessing an id.
 */
export async function VerifySubscriberTokenFor(
  token: string,
  methodId?: number,
): Promise<Awaited<ReturnType<typeof VerifySubscriberToken>>> {
  const result = await VerifySubscriberToken(token);
  if (!result.success || methodId === undefined || methodId === result.method?.id) return result;

  const target = await db.getSubscriberMethodById(Number(methodId));
  if (!target || target.subscriber_user_id !== result.user?.id) {
    return { success: false, error: "Channel not found" };
  }
  if (target.status !== "ACTIVE") return { success: false, error: "Channel is not active" };
  return { ...result, method: target };
}

/**
 * Login/Register subscriber - send verification code
 */
export async function SubscriberLogin(email: string): Promise<{ success: boolean; error?: string }> {
  if (!ValidateEmail(email)) {
    return { success: false, error: "Invalid email address" };
  }

  const normalizedEmail = email.toLowerCase().trim();
  const verificationCode = String(GenerateRandomNumber(6));
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes

  // Check if user exists
  let user = await db.getSubscriberUserByEmail(normalizedEmail);

  if (!user) {
    // Create new user
    user = await db.createSubscriberUser({
      email: normalizedEmail,
      status: "PENDING",
      verification_code: verificationCode,
      verification_expires_at: expiresAt,
    });
  } else {
    // Update verification code
    await db.updateSubscriberUser(user.id, {
      verification_code: verificationCode,
      verification_expires_at: expiresAt,
    });
  }

  // Get email template
  const template = await GetGeneralEmailTemplateById("subscription_account_code");
  if (!template) {
    return { success: false, error: "Email template not found" };
  }

  // Get site data for variables
  const siteData = await GetAllSiteData();
  const siteVars = siteDataToVariables(siteData);

  // Prepare variables
  const emailVars = {
    ...siteVars,
    email_code: verificationCode,
  };

  // Send email
  try {
    await sendEmail(
      template.template_html_body || "",
      template.template_subject || "Your Verification Code",
      emailVars,
      [normalizedEmail],
      undefined,
      template.template_text_body || "",
    );
    return { success: true };
  } catch (error) {
    console.error("Failed to send verification email:", error);
    return { success: false, error: "Failed to send verification email" };
  }
}

/**
 * Verify OTP and return token
 */
export async function VerifySubscriberOTP(
  email: string,
  code: string,
): Promise<{ success: boolean; error?: string; token?: string }> {
  if (!ValidateEmail(email)) {
    return { success: false, error: "Invalid email address" };
  }

  const normalizedEmail = email.toLowerCase().trim();
  const user = await db.getSubscriberUserByEmail(normalizedEmail);

  if (!user) {
    return { success: false, error: "User not found" };
  }

  // Check verification code
  if (user.verification_code !== code) {
    return { success: false, error: "Invalid verification code" };
  }

  // Check expiry
  if (user.verification_expires_at && new Date(user.verification_expires_at) < new Date()) {
    return { success: false, error: "Verification code expired" };
  }

  // Activate user
  await db.updateSubscriberUser(user.id, {
    status: "ACTIVE",
    verification_code: null,
    verification_expires_at: null,
  });
  // They typed the code we mailed them: whatever an earlier unsubscribe said, this
  // is the person saying yes again.
  await Unsuppress("email", normalizedEmail);

  // Create or get email method
  let method = await db.getSubscriberMethodByUserAndType(user.id, "email", normalizedEmail);
  if (!method) {
    method = await db.createSubscriberMethod({
      subscriber_user_id: user.id,
      method_type: "email",
      method_value: normalizedEmail,
      status: "ACTIVE",
      confirmed_at: new Date(),
    });
  } else if (method.status === "BOUNCED" || method.status === "PENDING") {
    // A code that arrived proves the mailbox takes mail, which is what a bounce
    // wanted to find out and what an invitation was waiting for. An address an
    // administrator added is PENDING until here, and the subscriptions they chose
    // start to deliver the moment it is not.
    await db.reactivateMethod(method.id);
  }

  // Generate token (1 year expiry)
  const tokenPayload: SubscriberTokenPayload = {
    subscriber_user_id: user.id,
    subscriber_method_id: method.id,
    email: normalizedEmail,
    type: "subscriber",
  };

  const token = await GenerateTokenWithExpiry(tokenPayload, "1y");
  return { success: true, token };
}

/**
 * Update subscription preferences
 */
/**
 * Sets one scoped subscription for the holder of a subscriber token (E1).
 *
 * Separate from `UpdateSubscriberPreferences`, which owns the inherited
 * all-or-nothing pair and dual-writes both tables. This one writes only the
 * scoped table, because a scoped subscription has no equivalent in the old
 * schema - there is nothing to mirror it onto, and inventing an ALL-scoped row
 * for it would subscribe the customer to everything, which is the opposite of
 * what they asked for.
 */
/** One method's scoped subscriptions, for the preferences screen. */
export async function GetScopedSubscriptions(
  methodId: number,
): Promise<Array<{ scope_type: string; scope_id: string; event_class: string; min_severity: string; status: string }>> {
  return await db.getScopedSubscriptionsForMethod(methodId);
}

export async function UpdateSubscriberScope(
  token: string,
  scope: {
    event_class: SubscriptionEventType;
    scope_type?: "ALL" | "PAGE" | "COMPONENT" | "GROUP";
    scope_id?: string;
    min_severity?: string;
    enabled?: boolean;
    /** The channel to edit; the token's own email method when absent. */
    method_id?: number;
  },
): Promise<{ success: boolean; error?: string }> {
  const verifyResult = await VerifySubscriberTokenFor(token, scope.method_id);
  if (!verifyResult.success || !verifyResult.user || !verifyResult.method) {
    return { success: false, error: verifyResult.error || "Invalid token" };
  }

  const scopeType = scope.scope_type ?? "ALL";
  // Empty string rather than null for ALL: it is part of the UNIQUE, and a NULL
  // in a unique index deduplicates on neither dialect.
  const scopeId = scopeType === "ALL" ? "" : (scope.scope_id ?? "");
  if (scopeType !== "ALL" && scopeId === "") {
    return { success: false, error: "A page or component scope needs an id" };
  }

  // Absent means "leave it alone", not "reset it to ANY". The dialog switches
  // between everything and a narrowed set without mentioning severity, and an
  // unconditional default there would silently discard a floor the subscriber
  // had set - the kind of loss nothing on the screen would report.
  let minSeverity = scope.min_severity;
  if (minSeverity === undefined) {
    const existing = await db.getScopedSubscriptionsForMethod(verifyResult.method.id);
    minSeverity =
      existing.find((r) => r.event_class === scope.event_class && r.scope_type === scopeType && r.scope_id === scopeId)
        ?.min_severity ?? "ANY";
  }
  if (minSeverity !== "ANY" && !isIncidentSeverity(minSeverity)) {
    return { success: false, error: `min_severity must be ANY or one of ${INCIDENT_SEVERITIES.join(", ")}` };
  }

  await db.upsertScopedSubscription({
    subscriber_user_id: verifyResult.user.id,
    subscriber_method_id: verifyResult.method.id,
    scope_type: scopeType,
    scope_id: scopeId,
    event_class: scope.event_class,
    min_severity: minSeverity,
    status: scope.enabled === false ? "INACTIVE" : "ACTIVE",
  });

  return { success: true };
}

/** One narrow scope, with the name a subscriber will recognise. */
export interface LabelledScope {
  event_class: string;
  scope_type: string;
  scope_id: string;
  min_severity: string;
  /** The monitor or page name, falling back to the raw id when it is gone. */
  label: string;
}

/**
 * A subscriber's narrow scopes, named.
 *
 * Labelled here rather than in the dialog because the dialog only knows the page
 * it is standing on, and a subscriber can hold scopes for components that are not
 * on it. Sending back raw ids would make the list unreadable for exactly the
 * subscriptions hardest to find again.
 *
 * A scope whose target has since been deleted keeps its raw id as the label
 * rather than being dropped: it is still a live row that still filters mail, and
 * hiding it would leave a subscriber unable to remove it.
 *
 * ALL rows are excluded. They are the mode, not an entry in a list, and
 * `scopeModeOf` reads them separately.
 */
export async function GetLabelledScopes(methodId: number): Promise<LabelledScope[]> {
  const rows = await db.getScopedSubscriptionsForMethod(methodId);
  const narrow = rows.filter((r) => r.scope_type !== "ALL" && r.status === "ACTIVE");
  if (narrow.length === 0) return [];

  const componentTags = narrow.filter((r) => r.scope_type === "COMPONENT").map((r) => r.scope_id);
  const monitors = componentTags.length > 0 ? await db.getMonitorsByTags(componentTags) : [];
  const nameByTag = new Map(monitors.map((m) => [m.tag, m.name]));

  const pageIds = [...new Set(narrow.filter((r) => r.scope_type === "PAGE").map((r) => r.scope_id))];
  const titleById = new Map<string, string>();
  for (const id of pageIds) {
    const page = await db.getPageById(Number(id));
    if (page) titleById.set(id, page.page_title);
  }

  return narrow.map((r) => ({
    event_class: r.event_class,
    scope_type: r.scope_type,
    scope_id: r.scope_id,
    min_severity: r.min_severity,
    label:
      r.scope_type === "COMPONENT"
        ? (nameByTag.get(r.scope_id) ?? r.scope_id)
        : (titleById.get(r.scope_id) ?? r.scope_id),
  }));
}

/**
 * Whether an event class is currently "everything" or "only what I chose".
 *
 * Read off the ALL row, because that row *is* the mode: narrow scopes are OR'd
 * with it, so while it is live nothing else narrows anything. A subscriber with
 * no rows at all counts as everything, which is what a bare subscribe means.
 */
export async function GetScopeMode(methodId: number, eventClass: string): Promise<"ALL" | "NARROW"> {
  const rows = await db.getScopedSubscriptionsForMethod(methodId);
  const all = rows.find((r) => r.event_class === eventClass && r.scope_type === "ALL");
  const hasNarrow = rows.some((r) => r.event_class === eventClass && r.scope_type !== "ALL");
  if (!all) return hasNarrow ? "NARROW" : "ALL";
  return all.status === "ACTIVE" ? "ALL" : "NARROW";
}

/**
 * Removes one narrow scope, and widens back to everything when it was the last.
 *
 * The widening is part of the same operation rather than a second call the UI
 * has to remember, because the two together are one invariant: a subscriber with
 * no narrow scopes is not subscribed to nothing, they are subscribed to
 * everything. Leaving them with an empty set and a retired ALL row would be a
 * silent, total unsubscribe performed by a remove button.
 */
export async function RemoveSubscriberScope(
  token: string,
  scope: { event_class: SubscriptionEventType; scope_type: string; scope_id: string; method_id?: number },
): Promise<{ success: boolean; error?: string; widened?: boolean }> {
  const verifyResult = await VerifySubscriberTokenFor(token, scope.method_id);
  if (!verifyResult.success || !verifyResult.user || !verifyResult.method) {
    return { success: false, error: verifyResult.error || "Invalid token" };
  }
  if (scope.scope_type === "ALL") {
    return { success: false, error: "Use the everything switch rather than removing the ALL scope" };
  }

  await db.deleteScopedSubscription(verifyResult.method.id, scope.event_class, scope.scope_type, scope.scope_id);

  const remaining = (await db.getScopedSubscriptionsForMethod(verifyResult.method.id)).filter(
    (r) => r.event_class === scope.event_class && r.scope_type !== "ALL",
  );
  if (remaining.length > 0) return { success: true, widened: false };

  await SetSubscriberScopeMode(token, scope.event_class, "ALL", scope.method_id);
  return { success: true, widened: true };
}

/**
 * Switches an event class between "everything" and "only what I chose".
 *
 * ALL and narrow scopes are OR'd by `getRecipientsForScopedEvent`, so a
 * component scope means nothing at all while the ALL row is live. Narrowing is
 * therefore *retiring the ALL row*, and that is the whole mechanism.
 *
 * Widening **deletes** the narrow rows rather than retiring them, so that
 * INACTIVE keeps its single meaning of "switched off by the inherited toggle".
 * That is what lets switching the class off and on again restore the subscriber
 * to the mode they were in. The cost is that the picks are gone rather than
 * parked, which the dialog says before it happens.
 */
export async function SetSubscriberScopeMode(
  token: string,
  eventClass: SubscriptionEventType,
  mode: "ALL" | "NARROW",
  methodId?: number,
): Promise<{ success: boolean; error?: string }> {
  const verifyResult = await VerifySubscriberTokenFor(token, methodId);
  if (!verifyResult.success || !verifyResult.user || !verifyResult.method) {
    return { success: false, error: verifyResult.error || "Invalid token" };
  }

  if (mode === "ALL") {
    await db.deleteNarrowScopedSubscriptions(verifyResult.method.id, eventClass);
    return await UpdateSubscriberScope(token, {
      event_class: eventClass,
      scope_type: "ALL",
      enabled: true,
      method_id: methodId,
    });
  }

  // Narrowing with nothing chosen yet would be a total unsubscribe, so the
  // caller has to have added at least one scope first.
  const narrow = (await db.getScopedSubscriptionsForMethod(verifyResult.method.id)).filter(
    (r) => r.event_class === eventClass && r.scope_type !== "ALL",
  );
  if (narrow.length === 0) {
    return { success: false, error: "Choose at least one page or component before narrowing" };
  }
  return await UpdateSubscriberScope(token, {
    event_class: eventClass,
    scope_type: "ALL",
    enabled: false,
    method_id: methodId,
  });
}

export async function UpdateSubscriberPreferences(
  token: string,
  preferences: { incidents?: boolean; maintenances?: boolean },
  methodId?: number,
): Promise<{ success: boolean; error?: string }> {
  const verifyResult = await VerifySubscriberTokenFor(token, methodId);
  if (!verifyResult.success || !verifyResult.user || !verifyResult.method) {
    return { success: false, error: verifyResult.error || "Invalid token" };
  }

  const { user, method } = verifyResult;

  // Handle incidents subscription
  if (preferences.incidents !== undefined) {
    const existingSub = await db.getUserSubscriptionsV2({
      subscriber_user_id: user.id,
      subscriber_method_id: method.id,
      event_type: "incidents",
    });

    if (preferences.incidents) {
      // Enable
      if (existingSub.length === 0) {
        await db.createUserSubscriptionV2({
          subscriber_user_id: user.id,
          subscriber_method_id: method.id,
          event_type: "incidents",
          status: "ACTIVE",
        });
      } else if (existingSub[0].status !== "ACTIVE") {
        await db.updateUserSubscriptionV2(existingSub[0].id, { status: "ACTIVE" });
      }
    } else {
      // Disable
      if (existingSub.length > 0 && existingSub[0].status === "ACTIVE") {
        await db.updateUserSubscriptionV2(existingSub[0].id, { status: "INACTIVE" });
      }
    }
  }

  // Handle maintenances subscription
  if (preferences.maintenances !== undefined) {
    const existingSub = await db.getUserSubscriptionsV2({
      subscriber_user_id: user.id,
      subscriber_method_id: method.id,
      event_type: "maintenances",
    });

    if (preferences.maintenances) {
      // Enable
      if (existingSub.length === 0) {
        await db.createUserSubscriptionV2({
          subscriber_user_id: user.id,
          subscriber_method_id: method.id,
          event_type: "maintenances",
          status: "ACTIVE",
        });
      } else if (existingSub[0].status !== "ACTIVE") {
        await db.updateUserSubscriptionV2(existingSub[0].id, { status: "ACTIVE" });
      }
    } else {
      // Disable
      if (existingSub.length > 0 && existingSub[0].status === "ACTIVE") {
        await db.updateUserSubscriptionV2(existingSub[0].id, { status: "INACTIVE" });
      }
    }
  }

  return { success: true };
}

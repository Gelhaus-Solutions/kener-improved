import db from "../db/db.js";
import { runAcrossOrgs } from "../db/orgContext.js";
import type { PersonalDataRows } from "../db/repositories/privacy.js";

type Row = Record<string, unknown>;

/**
 * I5. A subject access export: everything this instance holds about one email
 * address, across every organisation, machine-readable. What it holds but does
 * not hand out (secrets) is named in `withheld` rather than silently left out.
 */
export interface PersonalDataExport {
  email: string;
  /** UTC seconds. */
  generated_at: number;
  admin_accounts: Array<{
    account: Row;
    org_memberships: Row[];
    roles: Row[];
    sessions: Row[];
    two_factor: { totp: Row | null; recovery_codes: { total: number; used: number } };
    api_keys_created: Row[];
    invitations: Row[];
    incidents_acknowledged: Row[];
    audit: { actions: Row[]; about: Row[] };
  }>;
  subscriptions: Array<{
    /** Null for an email method whose subscriber record is gone. */
    subscriber: Row | null;
    methods: Row[];
    subscriptions: Row[];
    legacy_subscriptions: Row[];
    deliveries: Row[];
  }>;
  /** KENER-63: as a reader of private status pages, in each org. */
  page_viewers: Array<{ viewer: Row; pages: Row[]; sessions: Row[] }>;
  withheld: string[];
}

export const WITHHELD = [
  "password hash",
  "two-factor secret and recovery code hashes",
  "API key hashes",
  "session and invitation tokens",
  "subscription verification codes",
  "page viewer sign-in codes and session ids",
];

const of = (rows: Row[], column: string, id: unknown): Row[] =>
  rows.filter((row) => Number(row[column]) === Number(id));

export function ShapePersonalData(email: string, rows: PersonalDataRows, now: number): PersonalDataExport {
  const admin_accounts = rows.users.map((account) => {
    const codes = of(rows.recoveryCodes, "user_id", account.id);
    return {
      account,
      org_memberships: of(rows.orgMemberships, "user_id", account.id),
      roles: of(rows.roles, "users_id", account.id),
      sessions: of(rows.sessions, "user_id", account.id),
      two_factor: {
        totp: of(rows.totp, "user_id", account.id)[0] ?? null,
        recovery_codes: { total: codes.length, used: codes.filter((c) => c.used_at !== null).length },
      },
      api_keys_created: of(rows.apiKeys, "created_by", account.id),
      invitations: rows.invitations.filter(
        (i) => Number(i.invited_user_id) === Number(account.id) || Number(i.invited_by_user_id) === Number(account.id),
      ),
      incidents_acknowledged: of(rows.incidentsAcknowledged, "acknowledged_by_user_id", account.id),
      audit: {
        actions: rows.auditByUser.filter((a) => String(a.actor_id) === String(account.id)),
        about: rows.auditAboutUser.filter((a) => String(a.target_id) === String(account.id)),
      },
    };
  });

  const methodsOf = (subscriberId: unknown) => of(rows.subscriberMethods, "subscriber_user_id", subscriberId);
  const deliveriesTo = (methods: Row[]) => {
    const ids = new Set(methods.map((m) => String(m.id)));
    return rows.deliveries.filter((d) => ids.has(String(d.target_id)));
  };
  const subscriptions: PersonalDataExport["subscriptions"] = rows.subscribers.map((subscriber) => {
    const methods = methodsOf(subscriber.id);
    return {
      subscriber,
      methods,
      subscriptions: of(rows.subscriptions, "subscriber_user_id", subscriber.id),
      legacy_subscriptions: of(rows.legacySubscriptions, "subscriber_user_id", subscriber.id),
      deliveries: deliveriesTo(methods),
    };
  });
  const known = new Set(rows.subscribers.map((s) => Number(s.id)));
  const orphans = rows.subscriberMethods.filter((m) => !known.has(Number(m.subscriber_user_id)));
  if (orphans.length > 0) {
    subscriptions.push({
      subscriber: null,
      methods: orphans,
      subscriptions: [],
      legacy_subscriptions: [],
      deliveries: deliveriesTo(orphans),
    });
  }

  const page_viewers = (rows.viewers ?? []).map((viewer) => ({
    viewer,
    pages: of(rows.viewerPages ?? [], "viewer_id", viewer.id),
    sessions: of(rows.viewerSessions ?? [], "viewer_id", viewer.id),
  }));

  return { email: email.trim(), generated_at: now, admin_accounts, subscriptions, page_viewers, withheld: WITHHELD };
}

export async function GetPersonalData(email: string): Promise<PersonalDataExport> {
  const rows = await runAcrossOrgs(() => db.getPersonalDataRows(email));
  return ShapePersonalData(email, rows, Math.floor(Date.now() / 1000));
}

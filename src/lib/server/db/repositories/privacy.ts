import { BaseRepository } from "./base.js";

type Row = Record<string, unknown>;

/** Every row that names one email address or a user or subscriber found by it (I5). */
export interface PersonalDataRows {
  users: Row[];
  orgMemberships: Row[];
  roles: Row[];
  sessions: Row[];
  totp: Row[];
  recoveryCodes: Row[];
  apiKeys: Row[];
  invitations: Row[];
  auditByUser: Row[];
  auditAboutUser: Row[];
  incidentsAcknowledged: Row[];
  subscribers: Row[];
  subscriberMethods: Row[];
  subscriptions: Row[];
  legacySubscriptions: Row[];
  deliveries: Row[];
  /** KENER-63: private-page viewers with this address, their pages and sessions. */
  viewers: Row[];
  viewerPages: Row[];
  viewerSessions: Row[];
}

const ID_CHUNK = 500;

/**
 * The subject access read (I5). **Unscoped on purpose:** a person is one
 * identity across every org, so the instance owner's export covers all of them.
 * Secrets (password and recovery code hashes, the TOTP secret, API key hashes,
 * session and invitation tokens, verification codes) are never selected.
 */
export class PrivacyRepository extends BaseRepository {
  private async byIds(table: string, column: string, ids: Array<number | string>, columns: string[]): Promise<Row[]> {
    const out: Row[] = [];
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      out.push(
        ...((await this.knexUnscoped(table)
          .whereIn(column, ids.slice(i, i + ID_CHUNK))
          .select(columns)
          .orderBy(columns[0], "asc")) as Row[]),
      );
    }
    return out;
  }

  async getPersonalDataRows(email: string): Promise<PersonalDataRows> {
    const address = email.trim().toLowerCase();
    const knex = this.knexUnscoped;

    const users = (await knex("users")
      .whereRaw("lower(email) = ?", [address])
      .select(
        "id",
        "email",
        "name",
        "is_active",
        "is_verified",
        "is_owner",
        "auth_provider",
        "oidc_issuer",
        "oidc_sub",
        "created_at",
        "updated_at",
      )
      .orderBy("id", "asc")) as Row[];
    const userIds = users.map((u) => Number(u.id));
    const actorIds = userIds.map(String);

    const subscribers = (await knex("subscriber_users")
      .whereRaw("lower(email) = ?", [address])
      .select("id", "org_id", "email", "status", "created_at", "updated_at")
      .orderBy("id", "asc")) as Row[];
    const subscriberIds = subscribers.map((s) => Number(s.id));

    const methodColumns = [
      "id",
      "org_id",
      "subscriber_user_id",
      "method_type",
      "method_value",
      "status",
      "created_at",
      "updated_at",
    ];
    const methods = new Map<number, Row>();
    for (const row of await this.byIds("subscriber_methods", "subscriber_user_id", subscriberIds, methodColumns)) {
      methods.set(Number(row.id), row);
    }
    // An email method can outlive or predate its subscriber row; the address alone finds it.
    for (const row of (await knex("subscriber_methods")
      .where("method_type", "email")
      .whereRaw("lower(method_value) = ?", [address])
      .select(methodColumns)) as Row[]) {
      methods.set(Number(row.id), row);
    }
    const subscriberMethods = [...methods.values()].sort((a, b) => Number(a.id) - Number(b.id));
    const methodIds = subscriberMethods.map((m) => String(m.id));

    const [
      orgMemberships,
      roles,
      sessions,
      totp,
      recoveryCodes,
      apiKeys,
      invitedUser,
      invitedBy,
      auditByUser,
      incidentsAcknowledged,
      subscriptions,
      legacySubscriptions,
    ] = await Promise.all([
      this.byIds("org_members", "user_id", userIds, ["user_id", "org_id", "is_org_owner", "created_at", "updated_at"]),
      this.byIds("users_roles", "users_id", userIds, ["users_id", "org_id", "roles_id", "created_at"]),
      this.byIds("sessions", "user_id", userIds, [
        "user_id",
        "active_org_id",
        "issued_at",
        "last_seen_at",
        "expires_at",
        "revoked_at",
        "revoked_reason",
        "mfa_level",
        "ip",
        "user_agent",
      ]),
      this.byIds("user_mfa_totp", "user_id", userIds, ["user_id", "confirmed_at", "created_at"]),
      this.byIds("user_mfa_recovery_codes", "user_id", userIds, ["user_id", "used_at", "created_at"]),
      this.byIds("api_keys", "created_by", userIds, [
        "id",
        "org_id",
        "name",
        "masked_key",
        "created_by",
        "status",
        "scopes",
        "created_at",
        "expires_at",
        "last_used_at",
        "last_used_ip",
        "revoked_at",
      ]),
      this.byIds("invitations", "invited_user_id", userIds, [
        "id",
        "org_id",
        "invitation_type",
        "invited_user_id",
        "invited_by_user_id",
        "invitation_status",
        "invitation_expiry",
        "created_at",
      ]),
      this.byIds("invitations", "invited_by_user_id", userIds, [
        "id",
        "org_id",
        "invitation_type",
        "invited_user_id",
        "invited_by_user_id",
        "invitation_status",
        "invitation_expiry",
        "created_at",
      ]),
      actorIds.length === 0
        ? Promise.resolve([] as Row[])
        : (knex("audit_log")
            .where("actor_type", "user")
            .whereIn("actor_id", actorIds)
            .select("*")
            .orderBy("id", "asc") as Promise<Row[]>),
      this.byIds("incidents", "acknowledged_by_user_id", userIds, [
        "id",
        "org_id",
        "title",
        "acknowledged_by_user_id",
        "acknowledged_at",
      ]),
      this.byIds("subscriber_subscriptions", "subscriber_user_id", subscriberIds, [
        "id",
        "org_id",
        "subscriber_user_id",
        "subscriber_method_id",
        "scope_type",
        "scope_id",
        "event_class",
        "min_severity",
        "notify_on",
        "status",
        "created_at",
      ]),
      this.byIds("user_subscriptions_v2", "subscriber_user_id", subscriberIds, [
        "id",
        "org_id",
        "subscriber_user_id",
        "subscriber_method_id",
        "event_type",
        "status",
        "created_at",
      ]),
    ]);

    const auditAboutUser =
      actorIds.length === 0
        ? []
        : ((await knex("audit_log")
            .where("target_type", "user")
            .whereIn("target_id", actorIds)
            .select("*")
            .orderBy("id", "asc")) as Row[]);

    const deliveries =
      methodIds.length === 0
        ? []
        : ((await knex("event_deliveries")
            .where("target_type", "subscriber_method")
            .whereIn("target_id", methodIds)
            .select(
              "id",
              "org_id",
              "event_id",
              "consumer",
              "target_id",
              "status",
              "attempts",
              "created_at",
              "last_attempt_at",
              "response_code",
              "error",
              "request_headers",
              "request_body",
            )
            .orderBy("id", "asc")) as Row[]);

    const invitations = new Map<number, Row>();
    for (const row of [...invitedUser, ...invitedBy]) invitations.set(Number(row.id), row);

    // KENER-63. The sign-in code hash and the session ids are never selected.
    const viewers = (await knex("page_viewers")
      .whereRaw("lower(email) = ?", [address])
      .select("id", "org_id", "email", "name", "status", "last_seen_at", "created_at", "updated_at")
      .orderBy("id", "asc")) as Row[];
    const viewerIds = viewers.map((v) => Number(v.id));
    const [viewerPages, viewerSessions] = await Promise.all([
      this.byIds("page_viewer_pages", "viewer_id", viewerIds, ["viewer_id", "org_id", "page_id", "created_at"]),
      this.byIds("viewer_sessions", "viewer_id", viewerIds, [
        "viewer_id",
        "org_id",
        "issued_at",
        "last_seen_at",
        "expires_at",
        "revoked_at",
        "ip",
        "user_agent",
      ]),
    ]);

    return {
      users,
      orgMemberships,
      roles,
      sessions,
      totp,
      recoveryCodes,
      apiKeys,
      invitations: [...invitations.values()].sort((a, b) => Number(a.id) - Number(b.id)),
      auditByUser,
      auditAboutUser,
      incidentsAcknowledged,
      subscribers,
      subscriberMethods,
      subscriptions,
      legacySubscriptions,
      deliveries,
      viewers,
      viewerPages,
      viewerSessions,
    };
  }
}

import type { Cookies } from "@sveltejs/kit";
import type { SessionRecord, UserRecordPublic } from "$lib/server/types/db";

/**
 * Who is acting: a signed-in person, or an API key (KENER-72).
 *
 * The audit log and the event bus record this rather than `user`, so a change an
 * integration made through `/api/v5` is attributed to the key that made it.
 */
export interface ActionActor {
  type: "user" | "api_key";
  id: number;
  /** Denormalised now, while the user or key still exists. */
  label: string;
}

/** The actor for a signed-in user. */
export function userActor(user: UserRecordPublic): ActionActor {
  return { type: "user", id: user.id, label: user.email ?? String(user.id) };
}

/**
 * What a handler may know about any caller, a person or an API key.
 *
 * An action marked `api: true` sees only this, and the compiler holds it to that:
 * a key has no user, no session and no cookies, so a handler that reads them
 * cannot be offered to one.
 */
export interface ApiActionContext {
  actor: ActionActor;
  /**
   * Permission ids, fetched once per request: the user's role permissions in the
   * acting org, or the key's scopes. Both are checked by the same `authorize`.
   */
  permissions: Set<string>;
  /** Correlates this call with logs and, from P1's audit log, with audit rows. */
  requestId: string;
  /** Client IP as SvelteKit resolved it, for audit rows. */
  ip: string | null;
  /** Inbound user agent, for audit rows. */
  userAgent: string | null;
  /**
   * The organisation this request acts in (I3f).
   *
   * For a session, written by `requireOrg`, which validates it. For an API key,
   * the org the key belongs to.
   */
  orgId: number;
}

/**
 * Everything a handler is allowed to know about a signed-in caller.
 *
 * Resolved once by the pipeline and passed to every handler, so no handler
 * re-reads cookies or re-queries permissions. Adding a field here is the way to
 * give handlers new request-scoped information; reaching around it is not.
 */
export interface ActionContext extends ApiActionContext {
  /** The authenticated admin user. Never null: authenticate() 401s first. */
  user: UserRecordPublic;
  /**
   * The session row the caller presented, resolved once by `authenticate`.
   *
   * Carries `mfa_level` (which A2b's enrolment guard reads) and the id, which is
   * how an action spares the caller's own session when revoking the others.
   */
  session: SessionRecord;
  /**
   * Raw cookies. Present because a handful of inherited handlers still read
   * them directly; prefer `user` and `permissions`. Will not survive P4's org
   * scoping unchanged.
   */
  cookies: Cookies;
}

/** The shape every action handler has. Returning a Response bypasses serialisation. */
export type ActionHandler<T = Record<string, unknown>> = (data: T, ctx: ActionContext) => Promise<unknown> | unknown;

/** A handler that also serves API keys: it sees no user, session or cookies. */
export type ApiActionHandler<T = Record<string, unknown>> = (
  data: T,
  ctx: ApiActionContext,
) => Promise<unknown> | unknown;

/**
 * Validates and narrows an action's payload, throwing (ideally an ActionError
 * with status 400) when it does not fit.
 *
 * Deliberately a plain function rather than a schema-library type: this repo has
 * no validation dependency, and inventing one here would be a separate decision.
 * A zod schema's `.parse` fits this signature unchanged if one is adopted later.
 */
export type ActionValidator<T = Record<string, unknown>> = (data: Record<string, unknown>) => T;

interface ActionDefinitionBase<T> {
  /** The action string clients send. Must match the file's own name. */
  action: string;

  /**
   * Additional action strings this same definition answers to.
   *
   * Exists because the inherited chain had a branch matching two strings
   * (`getMonitorAlertConfig` and `getMonitorAlertConfigById`). Splitting that
   * into two files would duplicate the handler; dropping one would silently
   * break a caller. Use this only for genuine aliases of one behaviour, never
   * to group two actions that merely look similar.
   */
  aliases?: string[];

  /**
   * Permission id required to run this.
   *
   * **Omit it.** The pipeline then looks the action up in ACTION_PERMISSION_MAP,
   * which keeps `allPerms.ts` the single source of truth and means an upstream
   * edit to that map keeps working with no change here. Set it explicitly only
   * for an action that has no entry there, which in practice means a
   * fork-invented action whose permission lives in `orgPerms.ts`.
   *
   * `null` means "authenticated is enough", matching the map's convention.
   */
  permission?: string | null;

  /**
   * Restricts this action to the **instance** superadmin (KENER-31).
   *
   * A separate axis from `permission`, not a value of it, because the two ask
   * different questions: `permission` asks what role the caller holds in the org
   * they are acting in, and this asks whether they run the installation at all.
   * An action with this flag sets `permission: null` - there is no per-org
   * permission that could be the right answer, and inventing one would seed it
   * into every org's role editor for a tenant to grant themselves.
   *
   * Enforced by `requireSuperadmin`, immediately after `authorize`. Declarative
   * rather than a check inside each handler so that the gate is visible in the
   * definition, greppable across the tree, and cannot be reached by a handler
   * that forgot to open with it.
   *
   * See `instanceController.ts` for what makes somebody a superadmin.
   */
  superadmin?: boolean;

  /**
   * Optional payload validation, run after authorization.
   *
   * Also the only way a handler gets a typed payload: whatever this returns is
   * what `handler` receives. Without it the handler sees the raw
   * `Record<string, unknown>`.
   */
  schema?: ActionValidator<T>;

  /** Seam for per-action rate limiting. Not enforced yet. */
  rateLimit?: { limit: number; windowSeconds: number };

  /**
   * Seam for the audit log.
   *
   * `false` opts out. `snapshot` is called before and after the handler so the
   * middleware can store a diff of what actually changed. Not enforced yet.
   */
  audit?: false | { targetType?: string; snapshot?: (data: T) => Promise<unknown> };
}

/**
 * One admin action.
 *
 * `api: true` also offers it to API keys at `POST /api/v5/actions/{action}`
 * (KENER-72): the same handler, the same `authorize`, the key's scopes in place
 * of a role's permissions. Its handler then receives `ApiActionContext`, so
 * reading `ctx.user` in it does not compile. Off by default: an action reaches
 * keys only once somebody has decided it should.
 */
export type ActionDefinition<T = Record<string, unknown>> =
  | (ActionDefinitionBase<T> & { api?: false; handler: ActionHandler<T> })
  | (ActionDefinitionBase<T> & { api: true; handler: ApiActionHandler<T> });

/**
 * A definition with its payload type erased.
 *
 * The registry and the pipeline hold every action in one collection and treat
 * them uniformly, so they cannot know each one's payload type. Individual action
 * files keep their real types through `satisfies ActionDefinition<T>`; this
 * erasure exists only at the boundary that has to be heterogeneous.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyActionDefinition = ActionDefinition<any>;

/**
 * Payload type for actions transcribed from the inherited chain.
 *
 * It is `any`, deliberately and temporarily. The chain read `data` as `any` and
 * passed it straight into controllers whose inputs have required fields, so
 * anything narrower (even `Record<string, unknown>`) would force edits at the
 * call sites and turn a transcription into a redesign, which is exactly the risk
 * this migration is trying not to take.
 *
 * The name is the point: it marks every handler that has not been given a real
 * payload type yet. Replacing one with an interface plus a `schema` is a
 * self-contained improvement, and is worth doing first for anything that takes
 * an id, a secret, or a permission-relevant field.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type LegacyPayload = any;

/**
 * An error carrying the HTTP status the client should see.
 *
 * Anything else thrown becomes a 500, which matches how the inherited chain
 * behaved for every failure. Throw this when the status is part of the meaning:
 * a 400 for a bad payload, a 403 for a check the handler makes itself.
 */
export class ActionError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ActionError";
  }
}

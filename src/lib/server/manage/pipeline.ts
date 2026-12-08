import { json } from "@sveltejs/kit";
import type { RequestEvent } from "@sveltejs/kit";
import { getActionDefinition, isApiAction } from "./registry.js";
import { ActionError, userActor } from "./types.js";
import type { ActionContext, AnyActionDefinition, ApiActionContext } from "./types.js";
import { API_KEY_SCOPES, WILDCARD_SCOPE } from "$lib/apiScopes.js";
import { authenticate } from "./middleware/authenticate.js";
import { requireOrg } from "./middleware/requireOrg.js";
import { authorize, isKnownAction } from "./middleware/authorize.js";
import { requireSuperadmin } from "./middleware/requireSuperadmin.js";
import { requireMfaEnrolment } from "./middleware/requireMfa.js";
import { rateLimit } from "./middleware/rateLimit.js";
import { auditBefore, auditDiff, auditWrite, auditOutcomeOnly } from "./middleware/audit.js";
import { emitActionEvent } from "./middleware/events.js";
import { runWithEventContext, DEFAULT_ORG_ID } from "$lib/server/events/eventContext.js";

/**
 * The admin action pipeline.
 *
 * Order is load-bearing, not stylistic:
 *
 *   requestId -> authenticate -> requireMfa -> requireOrg -> authorize
 *             -> requireSuperadmin -> rateLimit
 *             -> validate -> audit:before -> handler -> audit:diff
 *             -> events -> audit:write -> errors
 *
 * The reasoning for each position lives on the middleware itself, so that
 * anyone about to move a step reads why it is where it is first. In short:
 * requireOrg both asserts and establishes so the context cannot be had without
 * the check; org context precedes validation and the audit snapshot so no query
 * runs unscoped; rate limiting sits after auth so tenants get separate buckets,
 * and before validation so floods stay cheap.
 *
 * `events` runs on success only, reusing the diff `audit:diff` already computed
 * rather than taking the same snapshot twice. It emits the *administrative*
 * events only; incidents and maintenances emit from inside the transaction that
 * changes them, because those must not be lost.
 *
 * `audit:write` runs after `events` and not before it, which is the one ordering
 * here that is about H8c rather than about cost. The audit log has a single
 * writer per change: if the action put anything on the bus, the audit consumer
 * writes the row from the event and this middleware stands down. It can only
 * know that after the emitting has happened.
 *
 * Every action is a file under `actions/<domain>/`. The transitional
 * `legacy.ts` fallback is gone: the registry is the only dispatch path.
 */
export async function runAction(event: RequestEvent): Promise<Response> {
  let payload: { action?: unknown; data?: unknown };
  try {
    payload = await event.request.json();
  } catch {
    return json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const action = typeof payload.action === "string" ? payload.action : "";
  const data = (payload.data ?? {}) as Record<string, unknown>;

  // Set by requestIdHandle, first in the hooks sequence. The fallback covers
  // direct calls to runAction that do not come through the hooks (tests).
  const requestId = event.locals.requestId ?? crypto.randomUUID();

  const def = getActionDefinition(action);

  // Declared out here so the catch can attribute a failure to the caller. A
  // denial or an error is at least as worth recording as a success.
  let ctx: ActionContext | null = null;

  try {
    const { user, permissions, session } = await authenticate(event.cookies);

    ctx = {
      user,
      actor: userActor(user),
      permissions,
      session,
      requestId,
      cookies: event.cookies,
      ip: safeClientAddress(event),
      userAgent: event.request.headers.get("user-agent"),
      // The org the session *claims*, pending the membership check a few lines
      // below, which overwrites this with the validated answer. It is seeded
      // rather than left undefined because the context has to exist before that
      // check runs: the catch at the bottom attributes failures with it,
      // including a failure of the check itself, and a refusal belongs in the
      // org that was asked for rather than in the default one.
      //
      // Nothing between here and `requireOrg` may use it to scope a query.
      orgId: session.active_org_id ?? DEFAULT_ORG_ID,
    };

    // Before requireOrg and before authorize: a user who owes the instance a
    // second factor is stopped whatever else is true of them, and telling them
    // about a missing permission first would send them off to fix the wrong
    // thing. See requireMfa.ts for why the admin API needs its own guard at all.
    await requireMfaEnrolment(action, ctx);

    // Returns the org and establishes it for the rest of this request, so every
    // repository call below - the audit snapshot included - is scoped without
    // anything else having to know about tenancy.
    ctx.orgId = await requireOrg(ctx);
  } catch (error: unknown) {
    return failureResponse(error, action, def, data, ctx);
  }

  // Deliberately after authenticate, not before it. The inherited chain
  // resolved the session first and only then consulted the permission map, so
  // an unknown action from a signed-out caller answered 401, not 400. Keeping
  // that order preserves the status codes and avoids telling an
  // unauthenticated caller which actions exist.
  if (!isKnownAction(action, def)) {
    return json({ error: "Unknown action" }, { status: 400 });
  }

  const sessionCtx = ctx;
  // KENER-31. The instance tier, for the handful of actions that act *on*
  // organisations rather than inside one. A no-op for every other action.
  return executeAction(action, def, data, sessionCtx, () => requireSuperadmin(def, sessionCtx));
}

/**
 * The same actions, called with an API key (KENER-72): `POST /api/v5/actions/{action}`.
 *
 * One handler, two transports. Everything after identifying the caller is
 * `executeAction`, the code the dashboard runs, so the permission check, the
 * validation, the audit row and the events cannot drift between them. What
 * differs is only who the caller is:
 *
 * - The key's scopes are its permissions. A scope is a permission id, so
 *   `authorize` reads them exactly as it reads a role's. `*` stands for every
 *   permission this build knows.
 * - Only actions marked `api: true` are offered. Anything else answers 404,
 *   the same as an action that does not exist: an action nobody has decided a
 *   key may run is one a key cannot find. Superadmin actions never are: a key
 *   belongs to one org, and they act on the instance.
 * - The org is the key's, entered by `orgResolveHandle` before this runs. There
 *   is no membership to check: the key was minted inside that org.
 * - No MFA guard: enrolment is a property of a person's session, and a key is
 *   not one.
 *
 * `apiAuthHandle` has already refused a missing, unknown, revoked or expired
 * key, and leaves this route's permission check to `authorize` here.
 */
export async function runApiAction(event: RequestEvent, action: string): Promise<Response> {
  const principal = event.locals.apiKey;
  if (!principal) {
    return json(apiError("UNAUTHORIZED", "Missing or invalid authorization header"), { status: 401 });
  }

  const def = getActionDefinition(action);
  if (!def || !isApiAction(def)) {
    return json(apiError("NOT_FOUND", `No API action named '${action}'`), { status: 404 });
  }

  let data: Record<string, unknown>;
  try {
    const text = await event.request.text();
    const parsed: unknown = text.trim() === "" ? {} : JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return json(apiError("BAD_REQUEST", "The body must be a JSON object"), { status: 400 });
    }
    data = parsed as Record<string, unknown>;
  } catch {
    return json(apiError("BAD_REQUEST", "Invalid JSON body"), { status: 400 });
  }

  const ctx: ApiActionContext = {
    actor: { type: "api_key", id: principal.id, label: principal.name },
    permissions: permissionsOfScopes(principal.scopes),
    requestId: event.locals.requestId ?? crypto.randomUUID(),
    ip: safeClientAddress(event),
    userAgent: event.request.headers.get("user-agent"),
    orgId: principal.orgId ?? DEFAULT_ORG_ID,
  };

  const response = await executeAction(action, def, data, ctx);
  return response.ok ? response : asApiError(response);
}

/**
 * Everything after the caller is known, for both transports.
 *
 * Order is load-bearing; see the comment at the top of this file.
 * `afterAuthorize` is the session transport's superadmin gate: it runs where
 * `requireSuperadmin` always ran, between `authorize` and `rateLimit`.
 */
async function executeAction(
  action: string,
  def: AnyActionDefinition | undefined,
  data: Record<string, unknown>,
  ctx: ApiActionContext,
  afterAuthorize?: () => void,
): Promise<Response> {
  try {
    authorize(action, def, ctx.permissions);

    afterAuthorize?.();

    await rateLimit(action, def, ctx);

    // isKnownAction guarantees a definition exists past this point: the
    // permission map and the registry now cover exactly the same action set,
    // which the boot-time check in registry.ts and the sync-time diff both
    // depend on.
    if (!def) {
      return json({ error: "Unknown action" }, { status: 400 });
    }

    const validated = def.schema ? def.schema(data) : data;

    const auditRecord = await auditBefore(action, def, validated, ctx);

    // Establishes who is acting for the whole handler, so a controller three
    // layers down can emit an event attributed to this caller without anyone
    // threading an actor argument through the call chain. See eventContext.ts.
    // Collects the ids of every event emitted anywhere under this handler, at
    // any depth. `auditWrite` reads it to decide whether the audit row is owed
    // by this middleware or by the audit consumer. See middleware/audit.ts.
    const emitted: string[] = [];
    const eventCtx = {
      actor_type: ctx.actor.type,
      actor_id: ctx.actor.id,
      actor_label: ctx.actor.label,
      correlation_id: ctx.requestId,
      org_id: ctx.orgId,
      emitted,
    };
    // The session transport passes an `ActionContext`, which is what a handler
    // without `api: true` is typed for; the API transport only ever reaches
    // handlers typed for `ApiActionContext`. The cast is that guarantee, made in
    // `runApiAction`, restated for the compiler.
    const handler = def.handler as (data: unknown, ctx: ApiActionContext) => unknown;
    const result = await runWithEventContext(eventCtx, async () => await handler(validated, ctx));

    // Order below is load-bearing. The diff is computed first because the event
    // middleware needs it; the administrative event is emitted second, because
    // whether anything was emitted is what decides the third step; the audit row
    // is written last, and only if the bus is not already carrying this change.
    //
    // `emitActionEvent` runs inside the same context as the handler so its own
    // emit lands in `emitted` too. Without that the twenty actions in the
    // administrative map would be audited twice: once here and once by the
    // consumer that receives what this just emitted.
    if (result instanceof Response) {
      const ok = result.ok;
      const outcome = ok ? "ok" : "error";
      const diff = await auditDiff(auditRecord, validated, outcome);
      if (ok) {
        await runWithEventContext(eventCtx, async () => {
          await emitActionEvent(action, validated, ctx, diff);
        });
      }
      auditWrite(auditRecord, validated, diff, outcome, result.status, emitted);
      return result;
    }

    const diff = await auditDiff(auditRecord, validated, "ok");
    await runWithEventContext(eventCtx, async () => {
      await emitActionEvent(action, validated, ctx, diff);
    });
    auditWrite(auditRecord, validated, diff, "ok", 200, emitted);
    return json(result, { status: 200 });
  } catch (error: unknown) {
    return failureResponse(error, action, def, data, ctx);
  }
}

/** The response, and the audit row, for a failure anywhere in either transport. */
function failureResponse(
  error: unknown,
  action: string,
  def: AnyActionDefinition | undefined,
  data: Record<string, unknown>,
  ctx: ApiActionContext | null,
): Response {
  const status = error instanceof ActionError ? error.status : 500;

  // 401s are not attributable to anyone and would let an unauthenticated
  // caller fill the log, so they are the one failure not recorded here.
  if (ctx) {
    // A 403 never reaches audit:before, by design: a denied action must not
    // run the snapshot queries it was denied the right to run. It still gets
    // a row, just without before/after.
    auditOutcomeOnly(action, def, data, ctx, status === 403 ? "denied" : "error", status);
  }

  if (error instanceof ActionError) {
    return json({ error: error.message }, { status: error.status });
  }
  // Everything else is a 500 carrying the message, which is what the
  // inherited chain did for every failure. Kept identical so migrating an
  // action cannot change how its errors look to the admin UI.
  console.log(error);
  const message = error instanceof Error ? error.message : String(error);
  return json({ error: message }, { status: 500 });
}

/**
 * A key's scopes as the permission set `authorize` checks.
 *
 * `*` is every permission this build knows, read at call time, so a permission
 * added later is covered without touching the key: "full access" keeps meaning
 * that. Minting such a key already requires holding every permission.
 */
export function permissionsOfScopes(scopes: readonly string[]): Set<string> {
  if (scopes.includes(WILDCARD_SCOPE)) return new Set(API_KEY_SCOPES.map((p) => p.id));
  return new Set(scopes);
}

const API_ERROR_CODES: Record<number, string> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  429: "TOO_MANY_REQUESTS",
};

function apiError(code: string, message: string) {
  return { error: { code, message } };
}

/**
 * The dashboard's `{ error: "message" }`, in the `{ error: { code, message } }`
 * shape every other `/api` route answers with.
 *
 * A handler that returned its own failing Response keeps its body if that body
 * is not the dashboard shape.
 */
async function asApiError(response: Response): Promise<Response> {
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return response;
  }
  const message = (body as { error?: unknown } | null)?.error;
  if (typeof message !== "string") return response;
  const code = API_ERROR_CODES[response.status] ?? "INTERNAL_ERROR";
  return json(apiError(code, message), { status: response.status });
}

/**
 * `event.getClientAddress()` throws when the adapter cannot determine an
 * address. An audit field is never worth failing a request over.
 */
function safeClientAddress(event: RequestEvent): string | null {
  try {
    return event.getClientAddress();
  } catch {
    return null;
  }
}

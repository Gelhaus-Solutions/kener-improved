import type { ActionContext, AnyActionDefinition } from "../types.js";
import { resolvedPermission } from "./authorize.js";
import { record } from "$lib/server/audit/writer.js";
import { diffSnapshots, redact, toJsonColumn } from "$lib/server/audit/redact.js";
import { GetNowTimestampUTC } from "$lib/server/tool.js";
import type { AuditOutcome } from "$lib/server/types/db.js";
import type { ActionDiff } from "./events.js";

/**
 * Audit capture, driven entirely by the registry entry.
 *
 * The rule this enforces: **a definition declares how to capture, never what to
 * write.** Every write action is logged with actor, action, outcome and request
 * id from the definition alone, with zero per-action code, because anything
 * needing a line per action is something that eventually gets a line missed, and
 * an audit log with gaps is not evidence.
 *
 * What an action may opt into:
 *   `audit: false`                  - not logged at all
 *   `audit: { targetType }`         - labels what kind of thing was acted on
 *   `audit: { snapshot }`           - called before and after; only changed keys
 *                                     are stored, redacted
 *
 * Reads are skipped by default. They are most of the traffic and least of the
 * evidence, and keeping them would bury the writes.
 *
 * Position is load-bearing: `before` runs after requireOrg, because a snapshot
 * is a database read and a read issued without an org context is a cross-tenant
 * read.
 */

export interface AuditRecord {
  action: string;
  permission: string | null | undefined;
  requestId: string;
  /**
   * The org the action ran in, captured here rather than read at write time.
   *
   * `record()` buffers and flushes on a timer, long after the request's org
   * context is gone, so the answer has to be frozen into the row while the
   * request still exists.
   */
  orgId: number;
  actorId: number;
  actorLabel: string;
  ip: string | null;
  userAgent: string | null;
  targetType: string | null;
  before: unknown;
  snapshot?: (data: Record<string, unknown>) => Promise<unknown>;
}

/**
 * The payload as the audit row and the event may keep it.
 *
 * An action whose payload is personal data declares `auditPayload` and records a
 * method id and a keyed hash instead of the address. When that function throws,
 * nothing of the payload is kept: a malformed payload on a failed call is the
 * likeliest place for the raw address to slip through.
 */
export function auditPayloadOf(
  def: AnyActionDefinition | undefined,
  data: Record<string, unknown>,
  result: unknown,
): Record<string, unknown> {
  if (!def?.auditPayload) return data;
  try {
    return def.auditPayload(data, result);
  } catch {
    return {};
  }
}

/** True when this action should produce an audit row at all. */
function shouldAudit(permission: string | null | undefined, def: AnyActionDefinition | undefined): boolean {
  if (def?.audit === false) return false;
  // An action with no permission mapping is still logged: "nobody decided what
  // this needs" is exactly the kind of thing an audit log should surface.
  if (typeof permission === "string" && permission.endsWith(".read")) return false;
  return true;
}

/** Captures pre-handler state, or null when the action is not audited. */
export async function auditBefore(
  action: string,
  def: AnyActionDefinition | undefined,
  data: Record<string, unknown>,
  ctx: ActionContext,
): Promise<AuditRecord | null> {
  const permission = resolvedPermission(action, def);
  if (!shouldAudit(permission, def)) return null;

  const audit = def?.audit ? def.audit : undefined;
  const snapshot = audit?.snapshot;

  let before: unknown;
  if (snapshot) {
    try {
      before = await snapshot(data);
    } catch (error) {
      // A snapshot is a nicety. Failing to take one must not fail the action it
      // was describing.
      console.error(`audit: before-snapshot failed for ${action}:`, error);
    }
  }

  return {
    action,
    permission,
    requestId: ctx.requestId,
    orgId: ctx.orgId,
    actorId: ctx.user.id,
    // Denormalised now, while the user still exists.
    actorLabel: ctx.user.email ?? String(ctx.user.id),
    ip: ctx.ip,
    userAgent: ctx.userAgent,
    targetType: audit?.targetType ?? null,
    before,
    snapshot,
  };
}

/**
 * Runs the after-snapshot and returns the before/after it computed.
 *
 * Split from the write so the pipeline can hand this diff to the event
 * middleware *before* deciding whether to write an audit row at all: the emit
 * has to happen first, because whether it happened is what the decision turns
 * on. Computing it once also keeps the snapshot to one pair of database reads
 * per action rather than two.
 *
 * Never throws: auditing must not be able to fail a request.
 */
export async function auditDiff(
  auditRecord: AuditRecord | null,
  data: Record<string, unknown>,
  outcome: AuditOutcome,
): Promise<ActionDiff | null> {
  if (!auditRecord || !auditRecord.snapshot || outcome !== "ok") return null;

  try {
    let after: unknown;
    try {
      after = await auditRecord.snapshot(data);
    } catch (error) {
      console.error(`audit: after-snapshot failed for ${auditRecord.action}:`, error);
    }
    const diff = diffSnapshots(auditRecord.before, after);
    return diff ? (diff as ActionDiff) : null;
  } catch (error) {
    console.error("audit: failed to diff", auditRecord.action, error);
    return null;
  }
}

/**
 * Writes the audit row for a completed action, unless the bus already owns it.
 *
 * **`emittedEventIds` is what makes the event bus the audit log's writer rather
 * than a second one.** An action that emitted an event has an audit row coming
 * from the audit consumer, built from that event; writing one here as well would
 * put the same change in the log twice, once under the action name and once
 * under the event type. So the middleware writes exactly the actions the bus
 * does not carry, which today is most of them, and stands down for the ones it
 * does.
 *
 * The observation is made rather than declared. The alternative was a list of
 * action names known to emit, and that list would have to include every action
 * whose *handler* reaches an emitting controller several layers down - a
 * relationship nothing checks and nobody would notice going stale.
 *
 * What this costs, stated plainly: for an action that emits, the audit row now
 * arrives through the relay instead of through the 500ms buffer, so it is
 * slower and it depends on the bus working. It is also, for the same reason,
 * more durable than the buffer it replaced - the outbox row commits with the
 * change itself and the delivery is retried for six hours, where a buffered row
 * is lost on a hard kill.
 *
 * Never throws.
 */
export function auditWrite(
  auditRecord: AuditRecord | null,
  data: Record<string, unknown>,
  diff: ActionDiff | null,
  outcome: AuditOutcome,
  statusCode: number,
  emittedEventIds: readonly string[],
): void {
  if (!auditRecord) return;
  if (emittedEventIds.length > 0) return;

  try {
    record({
      // The org `requireOrg` established, frozen into `auditRecord` when the
      // action started.
      //
      // **This was `null` until I3f, and null was not merely incomplete.**
      // `audit_log` is a tenant table, so the Audit Log screen reads it through
      // `where org_id = ?` - and a null matches no org at all. From I3c onwards
      // every administrative action wrote a row that nothing could ever display.
      // Found when I3b's deferred NOT NULL turned the invisible write into a
      // failing one.
      org_id: auditRecord.orgId,
      ts: GetNowTimestampUTC(),
      request_id: auditRecord.requestId,
      actor_type: "user",
      actor_id: String(auditRecord.actorId),
      actor_label: auditRecord.actorLabel,
      action: auditRecord.action,
      permission: auditRecord.permission ?? null,
      target_type: auditRecord.targetType,
      target_id: extractTargetId(data),
      outcome,
      status_code: statusCode,
      ip: auditRecord.ip,
      user_agent: auditRecord.userAgent,
      before_json: diff ? toJsonColumn(diff.before) : null,
      after_json: diff ? toJsonColumn(diff.after) : null,
      // The payload identifies what was acted on even without a snapshot, so a
      // redacted copy is kept for the actions that have not opted into one.
      meta_json: auditRecord.snapshot ? null : toJsonColumn(redact(data)),
    });
  } catch (error) {
    console.error("audit: failed to record", auditRecord.action, error);
  }
}

/**
 * Best-effort target id from the payload.
 *
 * The chain used a dozen different names for "the thing being acted on", and
 * requiring each action to declare one would be exactly the per-action code this
 * design avoids. Guessing is fine here: it is a convenience column for
 * filtering, and the full payload is in `meta_json` regardless.
 */
function extractTargetId(data: Record<string, unknown>): string | null {
  for (const key of ["id", "tag", "monitor_tag", "page_id", "incident_id", "maintenance_id", "email", "key"]) {
    const v = data[key];
    if (typeof v === "string" || typeof v === "number") return String(v);
  }
  return null;
}

/**
 * Records a failed attempt: a denial or an error.
 *
 * Separate from the before/after pair because a failure has no "after", and a
 * denial must not take a snapshot: running the read that the caller was just
 * refused would be a small but real information leak through timing and load.
 *
 * Fire-and-forget on purpose. The request is already being answered and the
 * writer is buffered, so there is nothing to await.
 */
export function auditOutcomeOnly(
  action: string,
  def: AnyActionDefinition | undefined,
  data: Record<string, unknown>,
  ctx: ActionContext,
  outcome: AuditOutcome,
  statusCode: number,
): void {
  const permission = resolvedPermission(action, def);
  // Denials are recorded even for reads: being refused a read is a security
  // event in a way that performing one is not.
  if (def?.audit === false) return;
  if (outcome !== "denied" && typeof permission === "string" && permission.endsWith(".read")) return;

  const recordedData = auditPayloadOf(def, data, undefined);
  try {
    record({
      // Same fix as `auditWrite`, and this one matters most of the three: a
      // denial is the row an operator goes looking for. It may be recorded
      // *before* `requireOrg` ran - a caller refused for not belonging to the
      // org they named never gets that far - so this is the org the session
      // asked for rather than one that was approved, which is exactly the right
      // attribution for a refusal.
      org_id: ctx.orgId,
      ts: GetNowTimestampUTC(),
      request_id: ctx.requestId,
      actor_type: "user",
      actor_id: String(ctx.user.id),
      actor_label: ctx.user.email ?? String(ctx.user.id),
      action,
      permission: permission ?? null,
      target_type: def?.audit ? (def.audit.targetType ?? null) : null,
      target_id: extractTargetId(recordedData),
      outcome,
      status_code: statusCode,
      ip: ctx.ip,
      user_agent: ctx.userAgent,
      before_json: null,
      after_json: null,
      meta_json: toJsonColumn(redact(recordedData)),
    });
  } catch (error) {
    console.error("audit: failed to record failure for", action, error);
  }
}

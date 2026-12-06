import type { EventDeliveryRecord } from "./types.js";

// Comparing what a shadow consumer would have sent against what the old path
// actually sent.
//
// The old paths are deleted, so this is history: it reads the rows written while
// both existed and nothing writes new ones. It was the artefact the P6 cutover
// was decided on. The question it answers is
// not "does the new code look right" but "over the last few weeks of real
// traffic, did the new path ever resolve a different set of recipients, or
// render a different message, than the path customers are currently receiving".
// Only one of the answers below is a reason to stop, and it is worth naming
// which:
//
//   MISSING_SHADOW is the dangerous verdict. It means the old path notified
//   somebody the new path would not have, so flipping would silently drop that
//   notification. Every other verdict is either agreement or an over-send, and
//   an over-send is embarrassing rather than harmful.
//
// The pairing is deliberately not "same consumer": a rehearsal and a real send
// share an event and a target, so they would collide on the delivery UNIQUE if
// they also shared a consumer name. Each shadow consumer therefore has a named
// legacy counterpart, listed below.

/** Which legacy consumer each shadow consumer should be compared against. */
export const SHADOW_PAIRS: Record<string, string> = {
  // The removed subscriber sender wrote its rows under the `email` consumer.
  subscribers: "email",
  // The removed inline alert sender wrote its rows under `alert_trigger`.
  triggers: "alert_trigger",
};

export type DiffVerdict =
  /** Both sides present and the message matches. */
  | "MATCH"
  /** Both sides present, but the rendered message differs. */
  | "BODY_DIFFERS"
  /** Both sides present; the legacy row stores no body, so only presence agrees. */
  | "PRESENCE_ONLY"
  /** The rehearsal resolved a target the old path did not send to: an over-send. */
  | "MISSING_LIVE"
  /** The old path sent to a target the rehearsal did not resolve: a dropped notification. */
  | "MISSING_SHADOW"
  /** The rehearsal itself failed to resolve or render. */
  | "SHADOW_ERROR";

export interface DiffRow {
  event_id: string;
  event_type: string | null;
  occurred_at: number | null;
  consumer: string;
  legacy_consumer: string;
  target_type: string;
  target_id: string;
  verdict: DiffVerdict;
  shadow_body: string | null;
  live_body: string | null;
  shadow_error: string | null;
  live_error: string | null;
  /** The fields that differ, when the verdict is BODY_DIFFERS. */
  differing_fields: string[];
}

/**
 * The parts of a rendered subscriber email that are worth comparing.
 *
 * Not the whole stored object, and the exclusion is the point. Both sides embed
 * the full site variable map, which carries values that legitimately differ
 * between the moment the old path rendered and the moment the rehearsal did - a
 * site title edited in between, a logo URL rebuilt. Diffing those would report a
 * difference on every row and the diff would be abandoned within a day.
 *
 * What is left is the content of the notification: who it went to, what it said,
 * and where it pointed.
 */
function comparableEmail(body: string | null): Record<string, unknown> | null {
  if (!body) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return null;
  }
  const variables = (parsed.variables ?? {}) as Record<string, unknown>;
  return {
    toEmails: parsed.toEmails,
    templateSubject: parsed.templateSubject,
    update_subject: variables.update_subject,
    update_text: variables.update_text,
    update_id: variables.update_id,
    cta_url: variables.cta_url,
    title: variables.title,
    event_type: variables.event_type,
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

/** Field names whose values differ between two comparable objects. */
function differingFields(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => stableStringify(a[k]) !== stableStringify(b[k])).sort();
}

/**
 * The identity of a delivery target, for use as a Map key.
 *
 * JSON rather than a separator character. This used to join the two with a
 * literal NUL byte, which worked - nothing can appear in a `target_id` that
 * collides with it - but a NUL in a source file makes `grep` treat the whole
 * file as binary and report nothing at all, silently. That is a bad trade for a
 * key that is never persisted or compared outside this module.
 */
function targetKey(row: { target_type: string; target_id: string }): string {
  return JSON.stringify([row.target_type, row.target_id]);
}

/**
 * Compares one event's rehearsal rows against its real ones.
 *
 * Pure, so the verdict logic is testable without a database. `shadow` and `live`
 * are the deliveries for a single event under a single shadow/legacy pair.
 */
export function diffEvent(args: {
  event_id: string;
  event_type: string | null;
  occurred_at: number | null;
  consumer: string;
  legacy_consumer: string;
  shadow: EventDeliveryRecord[];
  live: EventDeliveryRecord[];
}): DiffRow[] {
  const liveByTarget = new Map(args.live.map((r) => [targetKey(r), r]));
  const shadowByTarget = new Map(args.shadow.map((r) => [targetKey(r), r]));

  const base = {
    event_id: args.event_id,
    event_type: args.event_type,
    occurred_at: args.occurred_at,
    consumer: args.consumer,
    legacy_consumer: args.legacy_consumer,
  };

  const rows: DiffRow[] = [];

  for (const shadow of args.shadow) {
    const live = liveByTarget.get(targetKey(shadow));
    const shared = {
      ...base,
      target_type: shadow.target_type,
      target_id: shadow.target_id,
      shadow_body: shadow.request_body ?? null,
      live_body: live?.request_body ?? null,
      shadow_error: shadow.error ?? null,
      live_error: live?.error ?? null,
      differing_fields: [] as string[],
    };

    if (shadow.error) {
      rows.push({ ...shared, verdict: "SHADOW_ERROR" });
      continue;
    }
    if (!live) {
      rows.push({ ...shared, verdict: "MISSING_LIVE" });
      continue;
    }

    const a = comparableEmail(shadow.request_body ?? null);
    const b = comparableEmail(live.request_body ?? null);
    if (!a || !b) {
      // One side stores no replayable body. True for triggers by design: the
      // live sender substitutes environment secrets before rendering, so its
      // body is deliberately not kept. Presence still agrees, and that is what
      // is claimed.
      rows.push({ ...shared, verdict: "PRESENCE_ONLY" });
      continue;
    }

    const fields = differingFields(a, b);
    rows.push({
      ...shared,
      verdict: fields.length === 0 ? "MATCH" : "BODY_DIFFERS",
      differing_fields: fields,
    });
  }

  // Anything the old path sent that the rehearsal never resolved. Listed last
  // because it is the finding that matters most and should be read against a
  // complete picture of the event.
  for (const live of args.live) {
    if (shadowByTarget.has(targetKey(live))) continue;
    rows.push({
      ...base,
      target_type: live.target_type,
      target_id: live.target_id,
      verdict: "MISSING_SHADOW",
      shadow_body: null,
      live_body: live.request_body ?? null,
      shadow_error: null,
      live_error: live.error ?? null,
      differing_fields: [],
    });
  }

  return rows;
}

/** Verdicts that mean the cutover is not safe yet, in the order they matter. */
export const BLOCKING_VERDICTS: readonly DiffVerdict[] = ["MISSING_SHADOW", "SHADOW_ERROR", "BODY_DIFFERS"];

/** True when this verdict should stop a flip to `live`. */
export function isBlocking(verdict: DiffVerdict): boolean {
  return BLOCKING_VERDICTS.includes(verdict);
}

/**
 * KENER-82: when a maintenance reminds subscribers that it is about to start.
 *
 * A maintenance has an ordered list of lead times, each the number of seconds
 * before the window opens at which one reminder goes out. The smallest one is
 * also the moment the occurrence turns READY, which is what the single
 * `reminder_buffer_hours` setting did before.
 */

export const MIN_LEAD_SECONDS = 60;
export const MAX_LEAD_SECONDS = 90 * 24 * 3600;
export const MAX_LEAD_COUNT = 8;

export interface LeadTimeSettings {
  reminder_buffer_hours?: number;
  reminder_lead_times_minutes?: number[];
}

export type LeadTimeParse = { ok: true; seconds: number[] } | { ok: false; error: string };

/** Minutes to a descending, deduplicated list of seconds. Rejects anything outside the bounds. */
export function parseLeadTimeMinutes(minutes: unknown): LeadTimeParse {
  if (!Array.isArray(minutes)) return { ok: false, error: "lead times must be a list of minutes" };
  const seconds: number[] = [];
  for (const entry of minutes) {
    if (typeof entry !== "number" || !Number.isInteger(entry)) {
      return { ok: false, error: "each lead time must be a whole number of minutes" };
    }
    const value = entry * 60;
    if (value < MIN_LEAD_SECONDS || value > MAX_LEAD_SECONDS) {
      return { ok: false, error: `each lead time must be between 1 minute and ${MAX_LEAD_SECONDS / 86400} days` };
    }
    seconds.push(value);
  }
  const unique = [...new Set(seconds)].sort((a, b) => b - a);
  if (unique.length > MAX_LEAD_COUNT) {
    return { ok: false, error: `at most ${MAX_LEAD_COUNT} lead times` };
  }
  return { ok: true, seconds: unique };
}

/** The text a person types: "1440, 60" or "1440 60". An empty text is an empty list. */
export function parseLeadTimeText(text: string): LeadTimeParse {
  const parts = text
    .split(/[\s,;]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const minutes: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return { ok: false, error: `'${part}' is not a whole number of minutes` };
    minutes.push(Number(part));
  }
  return parseLeadTimeMinutes(minutes);
}

/** What a maintenance stores: the minutes as JSON, or null for "use the site default". */
export function serializeLeadTimes(seconds: number[] | null): string | null {
  if (seconds === null || seconds.length === 0) return null;
  return JSON.stringify(seconds.map((value) => value / 60));
}

/** The stored column back to seconds, or null when the maintenance has no override of its own. */
export function readStoredLeadTimes(stored: string | null | undefined): number[] | null {
  if (!stored) return null;
  try {
    const parsed = parseLeadTimeMinutes(JSON.parse(stored));
    return parsed.ok && parsed.seconds.length > 0 ? parsed.seconds : null;
  } catch {
    return null;
  }
}

/**
 * The lead times in force for one maintenance, largest first and never empty:
 * its own list, else the site list, else the old single reminder buffer.
 */
export function resolveLeadTimes(stored: string | null | undefined, settings: LeadTimeSettings): number[] {
  const own = readStoredLeadTimes(stored);
  if (own) return own;
  if (settings.reminder_lead_times_minutes !== undefined) {
    const site = parseLeadTimeMinutes(settings.reminder_lead_times_minutes);
    if (site.ok && site.seconds.length > 0) return site.seconds;
  }
  const hours = Number(settings.reminder_buffer_hours);
  return [(Number.isFinite(hours) && hours >= 1 ? Math.floor(hours) : 1) * 3600];
}

/** The occurrence turns READY once the start is this close. */
export function readyBufferSeconds(leads: number[]): number {
  return leads[leads.length - 1];
}

/**
 * The reminders an occurrence has already passed when it is created or moved.
 * The creation notice stands in for those, so the smallest passed lead is where
 * reminding resumes. Null when no lead has been reached yet.
 */
export function passedLead(leads: number[], start: number, now: number): number | null {
  const remaining = start - now;
  const passed = leads.filter((lead) => remaining <= lead);
  return passed.length > 0 ? Math.min(...passed) : null;
}

export interface DueReminder {
  /** The lead time this reminder is for, in seconds. */
  lead: number;
  /** True for the smallest lead: the occurrence turns READY with it. */
  final: boolean;
}

/**
 * The one reminder to send for an occurrence now, or null.
 *
 * Several leads can be due at once (a scheduler that was down, a window moved
 * closer); they collapse into the smallest, because one mail saying "starts in
 * 40 minutes" is right and three for the same moment are noise.
 */
export function dueReminder(
  leads: number[],
  lastReminderLead: number | null,
  start: number,
  now: number,
): DueReminder | null {
  const remaining = start - now;
  if (remaining <= 0) return null;
  const due = leads.filter((lead) => (lastReminderLead === null || lead < lastReminderLead) && remaining <= lead);
  if (due.length === 0) return null;
  const lead = Math.min(...due);
  return { lead, final: lead === readyBufferSeconds(leads) };
}

/** The stored column as the minutes an API client reads and writes; null follows the site setting. */
export function leadTimesToMinutes(stored: string | null | undefined): number[] | null {
  const seconds = readStoredLeadTimes(stored);
  return seconds ? seconds.map((value) => value / 60) : null;
}

/** The error to answer a request with, or null when the body's lead times are absent or fine. */
export function leadTimesBodyError(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const parsed = parseLeadTimeMinutes(value);
  return parsed.ok ? null : `reminder_lead_times: ${parsed.error}`;
}

import { createHash } from "node:crypto";
import {
  GROUP_TYPE,
  HOME_PAGE_TOKEN,
  MONITOR_FIELDS,
  PAGE_FIELDS,
  type Declaration,
  type Json,
  type MonitorDecl,
  type PageDecl,
} from "./declaration.js";

/** What the API shows in place of a stored secret. */
export const MASKED_SECRET = "********";
const SECRET_KEYS = new Set(["body", "proxy", "connectionString", "secretString", "tlsKey"]);

export interface LiveMonitor {
  tag: string;
  monitor_type: string;
  managed_by?: string | null;
  config_hash?: string | null;
  [field: string]: unknown;
}

export interface LivePage {
  page_path: string;
  monitors?: { monitor_tag: string; position: number }[];
  managed_by?: string | null;
  config_hash?: string | null;
  [field: string]: unknown;
}

export interface Live {
  monitors: LiveMonitor[];
  pages: LivePage[];
}

export type Kind = "monitor" | "group" | "page";
export type Action = "create" | "adopt" | "update" | "delete" | "release" | "keep" | "noop";
/** `changed`: the file differs from what was last applied. `drifted`: the live resource differs from what was applied. */
export type Reason = "new" | "adopt" | "changed" | "drifted" | "orphan";

export interface FieldChange {
  field: string;
  /** Absent for a secret, whose value is never shown. */
  from?: unknown;
  to?: unknown;
}

export interface PlanItem {
  kind: Kind;
  /** The tag of a monitor or group, the path of a page. */
  key: string;
  action: Action;
  reason?: Reason;
  changes: FieldChange[];
  /** The request body to send for create, adopt, update and release. */
  body?: Record<string, unknown>;
  hash?: string;
}

export interface Plan {
  items: PlanItem[];
  /** Refuses the plan: a name the file uses that exists nowhere. */
  problems: string[];
  /** Live resources the dashboard owns and the file does not mention, left alone. */
  unmanaged: { monitors: number; pages: number };
}

export type OrphanMode = "report" | "prune" | "release";

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );

/** SHA-256 of a declaration's canonical JSON: key order and file formatting do not change it. */
export const hashDeclaration = (decl: MonitorDecl | PageDecl): string =>
  createHash("sha256").update(canonical(decl)).digest("hex");

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Appends where `declared` is not contained in `live`. Objects match key by key, so a key the file leaves out is
 * left alone; arrays must match whole; `null` matches an absent value. A secret reads back masked, so a declared
 * one cannot be compared here: the stored hash covers it.
 */
function diffValue(declared: unknown, live: unknown, path: string, secret: boolean, out: FieldChange[]): void {
  if (declared === null || declared === undefined) {
    if (live !== null && live !== undefined) out.push({ field: path, from: secret ? undefined : live, to: null });
    return;
  }
  if (isObject(declared)) {
    if (!isObject(live)) {
      out.push({ field: path, from: secret ? undefined : live, to: secret ? undefined : declared });
      return;
    }
    for (const [key, value] of Object.entries(declared)) {
      diffValue(value, live[key], `${path}.${key}`, secret || SECRET_KEYS.has(key), out);
    }
    return;
  }
  if (Array.isArray(declared)) {
    if (!Array.isArray(live) || live.length !== declared.length) {
      out.push({ field: path, from: secret ? undefined : live, to: secret ? undefined : declared });
      return;
    }
    // A header's value is the secret; its key is not.
    declared.forEach((item, i) => {
      const headerValue = path.endsWith(".headers") && isObject(item);
      if (isObject(item) && isObject(live[i])) {
        for (const [key, value] of Object.entries(item)) {
          diffValue(
            value,
            (live[i] as Record<string, unknown>)[key],
            `${path}[${i}].${key}`,
            secret || (headerValue && key === "value"),
            out,
          );
        }
      } else {
        diffValue(item, live[i], `${path}[${i}]`, secret, out);
      }
    });
    return;
  }
  if (secret && live === MASKED_SECRET) return;
  if (declared !== live) out.push({ field: path, from: secret ? undefined : live, to: secret ? undefined : declared });
}

function monitorChanges(decl: MonitorDecl, live: LiveMonitor): FieldChange[] {
  const out: FieldChange[] = [];
  for (const field of MONITOR_FIELDS) {
    if (decl[field] !== undefined) diffValue(decl[field], live[field], field, false, out);
  }
  return out;
}

function pageChanges(decl: PageDecl, live: LivePage): FieldChange[] {
  const out: FieldChange[] = [];
  for (const field of PAGE_FIELDS) {
    if (decl[field] === undefined) continue;
    if (field === "monitors") {
      const liveTags = [...(live.monitors ?? [])].sort((a, b) => a.position - b.position).map((m) => m.monitor_tag);
      if (canonical(liveTags) !== canonical(decl.monitors)) out.push({ field, from: liveTags, to: decl.monitors });
    } else {
      diffValue(decl[field], live[field], field, false, out);
    }
  }
  return out;
}

const withManaged = (body: Record<string, unknown>, hash: string) => ({
  ...body,
  managed_by: "config",
  config_hash: hash,
});

function decide(
  kind: Kind,
  key: string,
  decl: MonitorDecl | PageDecl,
  live: LiveMonitor | LivePage | undefined,
  changes: FieldChange[] | undefined,
): PlanItem {
  const hash = hashDeclaration(decl);
  // The identity (tag, path) is the URL on update and part of the body on create.
  const { tag: _tag, page_path: _path, ...fields } = decl as Record<string, unknown>;
  const create = kind === "page" ? { page_path: key, ...fields } : { tag: key, ...fields };
  if (!live) return { kind, key, action: "create", reason: "new", changes: [], body: withManaged(create, hash), hash };
  const update = withManaged(fields, hash);
  if (live.managed_by !== "config")
    return { kind, key, action: "adopt", reason: "adopt", changes: changes ?? [], body: update, hash };
  const hashMoved = live.config_hash !== hash;
  if (!hashMoved && (changes ?? []).length === 0) return { kind, key, action: "noop", changes: [], hash };
  return {
    kind,
    key,
    action: "update",
    reason: hashMoved ? "changed" : "drifted",
    changes: (changes ?? []).length > 0 ? changes! : [{ field: "(secret values)" }],
    body: update,
    hash,
  };
}

const pageKey = (live: LivePage) => (live.page_path === "" ? HOME_PAGE_TOKEN : live.page_path);

/**
 * What applying `decl` would do to `live`. Pure: nothing is sent. Orders creates and updates monitors, then groups,
 * then pages (a group needs its members, a page its monitors) and removals in the reverse order.
 */
export function buildPlan(decl: Declaration, live: Live, orphans: OrphanMode = "report"): Plan {
  const liveMonitors = new Map(live.monitors.map((m) => [m.tag, m]));
  const livePages = new Map(live.pages.map((p) => [pageKey(p), p]));
  const items: PlanItem[] = [];
  const problems: string[] = [];

  for (const [kind, list] of [
    ["monitor", decl.monitors],
    ["group", decl.groups],
  ] as const) {
    for (const d of list) {
      const l = liveMonitors.get(d.tag);
      items.push(decide(kind, d.tag, d, l, l ? monitorChanges(d, l) : undefined));
    }
  }
  for (const d of decl.pages) {
    const l = livePages.get(d.page_path);
    if (!l && d.page_path === HOME_PAGE_TOKEN)
      problems.push("page '~home': the home page does not exist on this Kener");
    items.push(decide("page", d.page_path, d, l, l ? pageChanges(d, l) : undefined));
  }

  const declaredMonitorTags = new Set([...decl.monitors, ...decl.groups].map((m) => m.tag));
  const declaredPagePaths = new Set(decl.pages.map((p) => p.page_path));
  const orphanItems: PlanItem[] = [];
  for (const l of live.pages) {
    if (l.managed_by !== "config" || declaredPagePaths.has(pageKey(l))) continue;
    orphanItems.push(orphan("page", pageKey(l), orphans, pageKey(l) === HOME_PAGE_TOKEN));
  }
  for (const l of live.monitors) {
    if (l.managed_by !== "config" || declaredMonitorTags.has(l.tag)) continue;
    orphanItems.push(orphan(l.monitor_type === GROUP_TYPE ? "group" : "monitor", l.tag, orphans, false));
  }
  const rank = { page: 0, group: 1, monitor: 2 } as const;
  orphanItems.sort((a, b) => rank[a.kind] - rank[b.kind]);
  items.push(...orphanItems);

  const remaining = new Set([
    ...declaredMonitorTags,
    ...live.monitors
      .map((m) => m.tag)
      .filter((t) => !(orphans === "prune" && orphanItems.some((o) => o.kind !== "page" && o.key === t))),
  ]);
  for (const g of decl.groups) {
    for (const m of (g.type_data as { monitors: { tag: string }[] }).monitors) {
      if (!remaining.has(m.tag))
        problems.push(`group '${g.tag}': member '${m.tag}' is neither declared nor on this Kener`);
    }
  }
  for (const p of decl.pages) {
    for (const tag of (p.monitors as string[] | undefined) ?? []) {
      if (!remaining.has(tag))
        problems.push(`page '${p.page_path}': monitor '${tag}' is neither declared nor on this Kener`);
    }
  }

  return {
    items,
    problems,
    unmanaged: {
      monitors: live.monitors.filter((m) => m.managed_by !== "config" && !declaredMonitorTags.has(m.tag)).length,
      pages: live.pages.filter((p) => p.managed_by !== "config" && !declaredPagePaths.has(pageKey(p))).length,
    },
  };
}

function orphan(kind: Kind, key: string, mode: OrphanMode, protectedItem: boolean): PlanItem {
  // The home page always exists: removing it from the file hands it back, whatever the mode.
  if (protectedItem || mode === "release") {
    return { kind, key, action: "release", reason: "orphan", changes: [], body: { managed_by: null } };
  }
  return { kind, key, action: mode === "prune" ? "delete" : "keep", reason: "orphan", changes: [] };
}

/** Whether applying this plan would change anything. */
export const hasChanges = (plan: Plan): boolean => plan.items.some((i) => i.action !== "noop" && i.action !== "keep");

/**
 * What differs from the last apply, rather than from the file: live resources edited behind the file's back, and
 * resources the file no longer declares. A change made to the file and not applied yet is not drift.
 */
export const driftOf = (plan: Plan): PlanItem[] =>
  plan.items.filter((i) => i.reason === "drifted" || i.reason === "orphan");

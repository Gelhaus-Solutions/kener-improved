import { driftOf, type FieldChange, type Plan, type PlanItem } from "./plan.js";

const MARK: Record<string, string> = {
  create: "+",
  adopt: "~",
  update: "~",
  delete: "-",
  release: ">",
  keep: "?",
  noop: "=",
};

const show = (v: unknown): string => {
  const text = typeof v === "string" ? v : JSON.stringify(v);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};

const change = (c: FieldChange): string =>
  "to" in c && c.from !== undefined ? `${c.field}: ${show(c.from)} -> ${show(c.to)}` : c.field;

function line(item: PlanItem): string {
  const what = `${item.kind} ${item.key}`;
  switch (item.action) {
    case "create":
      return `+ ${what}`;
    case "adopt":
      return `~ ${what}: takes over the live one${item.changes.length ? ` (${item.changes.map(change).join("; ")})` : ""}`;
    case "update":
      return `~ ${what}: ${item.reason === "drifted" ? "edited behind the file" : "changed in the file"} (${item.changes.map(change).join("; ")})`;
    case "delete":
      return `- ${what}: no longer declared${item.kind === "page" ? "" : ", its history goes with it"}`;
    case "release":
      return `> ${what}: no longer declared, handed back to the dashboard`;
    case "keep":
      return `? ${what}: no longer declared, kept (--prune deletes it, --release hands it back)`;
    default:
      return `= ${what}`;
  }
}

/** The plan as lines for a person. No request body appears: they carry secrets. */
export function formatPlan(plan: Plan, { all = false } = {}): string {
  const lines = plan.items.filter((i) => all || i.action !== "noop").map(line);
  for (const p of plan.problems) lines.push(`! ${p}`);
  const count = (a: string) => plan.items.filter((i) => i.action === a).length;
  const parts = ["create", "adopt", "update", "delete", "release", "keep"]
    .map((a) => [a, count(a)] as const)
    .filter(([, n]) => n > 0)
    .map(([a, n]) => `${n} ${a}`);
  lines.push(
    `${parts.length ? parts.join(", ") : "nothing to do"}; ${count("noop")} in sync` +
      `; the dashboard owns ${plan.unmanaged.monitors} other monitors and ${plan.unmanaged.pages} other pages`,
  );
  return lines.join("\n");
}

export function formatDrift(plan: Plan): string {
  const drift = driftOf(plan);
  if (drift.length === 0) return "No drift: everything the file declared is as it was applied.";
  return [...drift.map(line), `${drift.length} differ from the last apply`].join("\n");
}

/** The plan as JSON for a pipeline: no bodies. */
export function planJson(plan: Plan) {
  return {
    items: plan.items.map(({ body: _body, ...item }) => item),
    problems: plan.problems,
    unmanaged: plan.unmanaged,
    drift: driftOf(plan).map(({ kind, key, reason }) => ({ kind, key, reason })),
  };
}

import type { ApplyResult } from "./apply.js";
import type { ImportPlan } from "./plan.js";
import type { ReportNote } from "./types.js";

function counts<T extends { action: string }>(rows: T[]): string {
  const create = rows.filter((r) => r.action === "create").length;
  const exists = rows.length - create;
  return `${create} to create, ${exists} already imported`;
}

function section(title: string, notes: ReportNote[]): string[] {
  if (notes.length === 0) return [];
  return [
    "",
    `${title} (${notes.length})`,
    ...notes.map((n) => `  - ${n.kind}${n.subject ? ` ${n.subject}` : ""}: ${n.reason}`),
  ];
}

/**
 * The plan and what it leaves out, in words.
 *
 * Printed for a dry run and a real run alike, so the same list is read before
 * and after. `notImported` is what Kener has no place for, `skipped` rows that
 * were refused, `lossy` rows written with less than the source held.
 */
export function formatReport(
  plan: ImportPlan,
  notImported: ReportNote[],
  apply: boolean,
  result?: ApplyResult,
): string {
  const components = plan.monitors.filter((m) => m.kind === "component");
  const groups = plan.monitors.filter((m) => m.kind === "group");
  const lines = [
    apply ? "Statuspage import" : "Statuspage import, dry run (nothing written; pass --apply to write)",
    "",
    `  components   ${counts(components)}`,
    `  groups       ${counts(groups)}`,
    `  incidents    ${counts(plan.incidents)}`,
    `  maintenance  ${counts(plan.maintenances)}`,
    plan.page ? `  page         /${plan.page.path} "${plan.page.title}"` : "  page         none",
  ];

  if (result) {
    lines.push(
      "",
      "Written",
      `  ${result.created.components} components, ${result.created.groups} groups, ${result.created.incidents} incidents, ${result.created.maintenances} maintenances, ${result.created.page_links} page links${result.page?.created ? ", page created" : ""}`,
    );
    lines.push(...section("Failed", result.failed));
  }

  lines.push(...section("Not imported", [...plan.skipped, ...notImported]));
  lines.push(...section("Imported with less than the source held", plan.lossy));
  return lines.join("\n");
}

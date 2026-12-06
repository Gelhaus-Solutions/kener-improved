import { applyStatuspagePlan, loadLiveRefs, type ApplyResult, type ImportStore, type ImportWriter } from "./apply.js";
import { planStatuspageImport, slugify, unportedNotes, type ImportPlan, type PlannedPage } from "./plan.js";
import { formatReport } from "./report.js";
import type { ReportNote, StatuspageData } from "./types.js";

export * from "./types.js";
export { normaliseStatuspage, ImportInputError } from "./normalise.js";
export { readExportFile, fetchStatuspage } from "./source.js";
export { planStatuspageImport, refKey, SOURCE } from "./plan.js";
export type { ImportPlan } from "./plan.js";

export interface RunOptions {
  data: StatuspageData;
  /** Notes from reading the file, shown with the rest. */
  readNotes?: ReportNote[];
  apply: boolean;
  tagPrefix: string;
  existingTags: ReadonlySet<string>;
  /** Null imports no page; undefined derives one from the source. */
  page?: PlannedPage | null;
  limits: { maxWindowSeconds: number; maxRows: number };
  writer: ImportWriter;
  store: ImportStore;
}

export interface RunOutcome {
  plan: ImportPlan;
  report: string;
  result?: ApplyResult;
  ok: boolean;
}

export function defaultPage(data: StatuspageData): PlannedPage {
  const name = data.page?.name?.trim() || "Status";
  return { path: slugify(data.page?.subdomain || name), title: name, header: name };
}

/** Plans the import and, with `apply`, writes it. The dry run is the same plan, unwritten. */
export async function runStatuspageImport(options: RunOptions): Promise<RunOutcome> {
  const { live, stale } = await loadLiveRefs(options.store, options.writer);
  const plan = planStatuspageImport(options.data, {
    tagPrefix: options.tagPrefix,
    existingTags: options.existingTags,
    refs: live,
    page: options.page === undefined ? defaultPage(options.data) : options.page,
    limits: options.limits,
  });
  const notImported = [...(options.readNotes ?? []), ...unportedNotes(options.data)];

  if (!options.apply) {
    return { plan, report: formatReport(plan, notImported, false), ok: true };
  }
  const result = await applyStatuspagePlan(plan, options.writer, options.store, stale);
  return { plan, result, report: formatReport(plan, notImported, true, result), ok: result.failed.length === 0 };
}

import { isComponentImpact } from "./impact.js";
import type { TemplateComponent } from "../types/incidentTemplate.js";

/**
 * Coerces stored or submitted JSON into components.
 *
 * Its own module, with no database import, so the fold dry run's repository can
 * read a template's components exactly as applying the template does.
 *
 * An unrecognised impact becomes MAJOR_OUTAGE rather than being dropped, because
 * a template that names a component clearly means to attach it, and losing the
 * component entirely is a worse answer than attaching it at the wrong severity -
 * one is visible on the incident and correctable in seconds, the other is
 * invisible until a customer asks why their service was not listed.
 */
export function parseComponents(value: unknown): TemplateComponent[] {
  let raw = value;
  if (typeof value === "string") {
    try {
      raw = value ? JSON.parse(value) : null;
    } catch {
      raw = null;
    }
  }
  if (!Array.isArray(raw)) return [];

  const components: TemplateComponent[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const tag = typeof record.monitor_tag === "string" ? record.monitor_tag.trim() : "";
    if (tag === "") continue;
    components.push({
      monitor_tag: tag,
      component_impact: isComponentImpact(record.component_impact) ? record.component_impact : "MAJOR_OUTAGE",
    });
  }
  return components;
}

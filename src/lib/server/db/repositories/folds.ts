import { BaseRepository } from "./base.js";
import { parseMappingRules } from "../../inbound/mapping.js";
import { parseComponents } from "../../incidents/templateComponents.js";

/**
 * B12d. What a fold keeps so it can be undone, and what it would leave pointing
 * at a monitor that is about to be hidden.
 *
 * **Two jobs in one repository because they are one operation's two halves.** The
 * fold record is the copy an unfold restores from; the surface lookup is what the
 * dry run shows before anything is written. Both are asked about the same set of
 * tags.
 */

export interface MonitorFoldRecord {
  id: number;
  org_id: number | null;
  parent_tag: string;
  /** JSON text. The parent as it was before the fold. */
  previous_parent: string;
  /** JSON text. Each member as it was before the fold. */
  previous_members: string;
  /** UTC seconds. */
  expires_at: number;
}

/** One place that names a monitor by tag, found by the dry run. */
export interface MonitorSurface {
  /** Which kind of place: a page, an SLO target and so on. */
  kind: SurfaceKind;
  /** The member the place names. */
  tag: string;
  /** A short human reference (page id, target name, incident id). */
  ref: string;
}

export type SurfaceKind =
  | "page"
  | "incident"
  | "maintenance"
  | "slo_target"
  | "report_schedule"
  | "webhook_scope"
  | "dependency"
  | "alert_config"
  | "inbound_endpoint"
  | "inbound_rule"
  | "incident_template";

const TABLE = "monitor_folds";

export class FoldsRepository extends BaseRepository {
  async getFold(parentTag: string): Promise<MonitorFoldRecord | undefined> {
    return await this.table(TABLE).where({ parent_tag: parentTag }).first();
  }

  async addFold(input: {
    parentTag: string;
    previousParent: unknown;
    previousMembers: unknown;
    expiresAt: number;
  }): Promise<void> {
    await this.table(TABLE).insert({
      parent_tag: input.parentTag,
      previous_parent: JSON.stringify(input.previousParent),
      previous_members: JSON.stringify(input.previousMembers),
      expires_at: input.expiresAt,
    });
  }

  async removeFold(parentTag: string): Promise<number> {
    return await this.table(TABLE).where({ parent_tag: parentTag }).delete();
  }

  /** Drops folds past their window. Returns how many. */
  async purgeExpiredFolds(nowSeconds: number): Promise<number> {
    return await this.table(TABLE).where("expires_at", "<", nowSeconds).delete();
  }

  /**
   * Every place that names one of these monitors, for the dry run.
   *
   * **Counted, not rewritten.** Q3 decided the operator confirms knowing what
   * will go quiet; nothing here changes a row. `excludeParentTag` drops the
   * dependency rows that are only the group containing its own members, which
   * are the fold itself rather than something it breaks.
   */
  async getSurfacesForMonitors(tags: string[], excludeParentTag: string): Promise<MonitorSurface[]> {
    if (tags.length === 0) return [];
    const out: MonitorSurface[] = [];
    const push = (kind: SurfaceKind, rows: Array<{ tag: string; ref: unknown }>) => {
      for (const row of rows) out.push({ kind, tag: row.tag, ref: String(row.ref ?? "") });
    };

    push(
      "page",
      await this.table("pages_monitors").whereIn("monitor_tag", tags).select("monitor_tag as tag", "page_id as ref"),
    );
    push(
      "incident",
      await this.table("incident_monitors")
        .whereIn("monitor_tag", tags)
        .select("monitor_tag as tag", "incident_id as ref"),
    );
    push(
      "maintenance",
      await this.table("maintenance_monitors")
        .whereIn("monitor_tag", tags)
        .select("monitor_tag as tag", "maintenance_id as ref"),
    );
    push(
      "slo_target",
      await this.table("sla_targets")
        .where("scope_type", "MONITOR")
        .whereIn("scope_ref", tags)
        .select("scope_ref as tag", "name as ref"),
    );
    push(
      "report_schedule",
      await this.table("report_schedules")
        .where("scope_type", "MONITOR")
        .whereIn("scope_ref", tags)
        .select("scope_ref as tag", "name as ref"),
    );
    push(
      "webhook_scope",
      await this.table("webhook_endpoint_scopes")
        .where("scope_type", "MONITOR")
        .whereIn("scope_value", tags)
        .select("scope_value as tag", "endpoint_id as ref"),
    );
    push(
      "alert_config",
      await this.table("monitor_alerts_config_monitors")
        .whereIn("monitor_tag", tags)
        .select("monitor_tag as tag", "monitor_alerts_id as ref"),
    );
    push(
      "inbound_endpoint",
      await this.table("inbound_endpoints")
        .whereIn("default_monitor_tag", tags)
        .select("default_monitor_tag as tag", "id as ref"),
    );

    // The rules are JSON text, so no WHERE can find a tag inside them: read the
    // endpoints that have any and match in code, with the receiver's own parser
    // so a rule it would drop is not counted either.
    const wanted = new Set(tags);
    const ruled = await this.table("inbound_endpoints").whereNotNull("mapping_rules").select("id", "mapping_rules");
    for (const endpoint of ruled) {
      parseMappingRules(endpoint.mapping_rules).forEach((rule, index) => {
        if (wanted.has(rule.monitor_tag)) {
          out.push({ kind: "inbound_rule", tag: rule.monitor_tag, ref: `${endpoint.id} rule ${index + 1}` });
        }
      });
    }

    // Also JSON text: the components a template attaches when it is applied.
    const templates = await this.table("incident_templates")
      .whereNotNull("default_components")
      .select("id", "name", "default_components");
    for (const template of templates) {
      for (const component of parseComponents(template.default_components)) {
        if (wanted.has(component.monitor_tag)) {
          out.push({
            kind: "incident_template",
            tag: component.monitor_tag,
            ref: String(template.name ?? template.id),
          });
        }
      }
    }

    const asChild = await this.table("component_dependencies")
      .whereIn("child_monitor_tag", tags)
      .whereNot("parent_monitor_tag", excludeParentTag)
      .select("child_monitor_tag as tag", "parent_monitor_tag as ref");
    const asParent = await this.table("component_dependencies")
      .whereIn("parent_monitor_tag", tags)
      .select("parent_monitor_tag as tag", "child_monitor_tag as ref");
    push("dependency", [...asChild, ...asParent]);

    return out;
  }
}

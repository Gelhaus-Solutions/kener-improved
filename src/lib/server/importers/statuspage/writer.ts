import db from "../../db/db.js";
import { CreateMonitor } from "../../controllers/monitorsController.js";
import { AddMonitorToPage, CreatePage } from "../../controllers/pagesController.js";
import { BackfillIncident } from "../../incidents/backfill.js";
import type { ImportStore, ImportWriter, StoredRef } from "./apply.js";
import { SOURCE } from "./plan.js";
import { equalWeights } from "./weights.js";

/** One-time: the rule `CreateMaintenance` uses for a window that does not repeat. */
const ONE_TIME_RRULE = "FREQ=MINUTELY;COUNT=1";

const DEFAULT_MONITOR_SETTINGS = JSON.stringify({
  uptime_formula_numerator: "up + maintenance",
  uptime_formula_denominator: "up + maintenance + down + degraded",
});

const monitorBase = {
  cron: "* * * * *",
  default_status: "UP",
  status: "ACTIVE",
  down_trigger: null,
  degraded_trigger: null,
  day_degraded_minimum_count: 1,
  day_down_minimum_count: 1,
  include_degraded_in_downtime: "NO",
  is_hidden: "NO",
  monitor_settings_json: DEFAULT_MONITOR_SETTINGS,
};

/** Writes through Kener's own controllers, inside the caller's `runWithOrg`. */
export const kenerWriter: ImportWriter = {
  async monitorExists(tag) {
    return (await db.getMonitorsByTag(tag)) !== undefined;
  },
  async incidentExists(id) {
    return (await db.getIncidentById(id)) !== undefined;
  },
  async maintenanceExists(id) {
    return (await db.getMaintenanceById(id)) !== undefined;
  },

  async createComponent(monitor) {
    await CreateMonitor({
      ...monitorBase,
      tag: monitor.tag,
      slug: monitor.slug,
      name: monitor.name,
      description: monitor.description,
      image: null,
      category_name: null,
      // A Statuspage component is a label people report against, not something
      // Kener can check: it computes nothing, and incidents and maintenance
      // colour its bar.
      monitor_type: "NONE",
      type_data: "",
    });
  },

  async createGroup(monitor, memberTags) {
    const weights = equalWeights(memberTags.length);
    await CreateMonitor({
      ...monitorBase,
      tag: monitor.tag,
      slug: monitor.slug,
      name: monitor.name,
      description: monitor.description,
      image: null,
      category_name: null,
      monitor_type: "GROUP",
      type_data: JSON.stringify({
        monitors: memberTags.map((tag, i) => ({ tag, weight: weights[i] })),
        executionDelay: 1000,
        latencyCalculation: "AVG",
        memberDisplay: "DRAWER",
      }),
    });
  },

  async ensurePage(page) {
    const existing = await db.getPageByPath(page.path);
    if (existing) return { id: existing.id, created: false };
    const created = await CreatePage({ page_path: page.path, page_title: page.title, page_header: page.header });
    return { id: created.id, created: true };
  },

  async addToPage(pageId, tag) {
    if (await db.monitorExistsOnPage(pageId, tag)) return false;
    await AddMonitorToPage(pageId, tag);
    return true;
  },

  async backfillIncident(incident, tags) {
    const result = await BackfillIncident({
      title: incident.title,
      start_date_time: incident.start,
      end_date_time: incident.end,
      severity: incident.severity,
      components: incident.components.map((c) => ({
        monitor_tag: tags.get(c.external_id)!,
        component_impact: c.component_impact,
      })),
      comments: incident.comments.map((c) => ({ comment: c.comment, state: c.state, commented_at: c.commented_at })),
      write_timeline: incident.write_timeline,
    });
    return { incident_id: result.incident_id };
  },

  /**
   * Written through the repository rather than `CreateMaintenance` and
   * `PostMaintenanceUpdate`: those mail every subscriber and stamp the post
   * with the current time, and this is a window that ended years ago.
   */
  async createMaintenance(maintenance, tags) {
    return await db.withTransaction(async () => {
      const row = await db.createMaintenance({
        title: maintenance.title,
        description: maintenance.description,
        start_date_time: maintenance.start,
        rrule: ONE_TIME_RRULE,
        timezone: null,
        duration_seconds: maintenance.end - maintenance.start,
        status: "ACTIVE",
        is_global: maintenance.components.length === 0 ? "YES" : "NO",
      });
      await db.addMonitorsToMaintenanceWithStatus(
        row.id,
        maintenance.components.map((id) => ({ monitor_tag: tags.get(id)!, monitor_impact: "MAINTENANCE" })),
      );
      const event = await db.createMaintenanceEvent({
        maintenance_id: row.id,
        start_date_time: maintenance.start,
        end_date_time: maintenance.end,
        status: "COMPLETED",
      });
      for (const update of maintenance.updates) {
        await db.createMaintenanceUpdate({
          maintenance_id: row.id,
          maintenance_event_id: event.id,
          update_text: update.text,
          event_status: update.status,
          posted_at: update.posted_at,
        });
      }
      return { maintenance_id: row.id };
    });
  },
};

export const kenerStore: ImportStore = {
  async listRefs(): Promise<StoredRef[]> {
    return (await db.getImportRefs(SOURCE)).map((r) => ({
      kind: r.kind,
      external_id: r.external_id,
      local_id: r.local_id,
      local_key: r.local_key,
    }));
  },
  async addRef(ref) {
    await db.insertImportRef({ source: SOURCE, ...ref });
  },
  async removeRef(kind, externalId) {
    await db.deleteImportRef(SOURCE, kind, externalId);
  },
};

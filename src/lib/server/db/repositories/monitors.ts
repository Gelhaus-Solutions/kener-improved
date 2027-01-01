import { isDeepStrictEqual } from "node:util";
import type { Knex as KnexType } from "knex";
import { BaseRepository, type MonitorFilter, type CountResult } from "./base.js";
import { currentOrgIdOrDefault } from "../orgContext.js";
import { slugFromTag } from "../monitorSlug.js";
import type { MonitorRecord, MonitorRecordInsert } from "../../types/db.js";
import { IsSqlDbType, SQL_DB_TYPE_RULE } from "../../../anywhere.js";

/**
 * Clamp the Confirmation Threshold to its 1–60 invariant at the data layer, so the bound holds
 * for every app write path (v4 API, manage API, clone, group), not only the v4 API validator.
 * A non-finite/missing value defaults to 1 (off).
 */
function clampConfirmationThreshold(value: number | null | undefined): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return 1;
  return Math.min(60, Math.max(1, n));
}

/** The save of an SQL monitor whose `dbType` Kener does not support. The API and the dashboard answer 400. */
export class SqlDbTypeError extends Error {
  constructor() {
    super(SQL_DB_TYPE_RULE);
    this.name = "SqlDbTypeError";
  }
}

type TypedMonitor = Pick<MonitorRecordInsert, "monitor_type" | "type_data">;

function dbTypeOf(monitor: TypedMonitor): unknown {
  try {
    return JSON.parse(monitor.type_data ?? "null")?.dbType;
  } catch {
    return undefined; // type_data that is not JSON has no dbType.
  }
}

const hasRefusedDbType = (monitor: TypedMonitor) => monitor.monitor_type === "SQL" && !IsSqlDbType(dbTypeOf(monitor));

/**
 * Repository for monitors CRUD operations
 */
export class MonitorsRepository extends BaseRepository {
  async getMonitorsByTags(tags: string[]): Promise<MonitorRecord[]> {
    return await this.table("monitors").whereIn("tag", tags);
  }

  async getMonitorsByTag(tag: string): Promise<MonitorRecord | undefined> {
    return await this.table("monitors").where("tag", tag).first();
  }

  /**
   * This org's tag prefix, or "" when it has none.
   *
   * Read per insert rather than cached: monitor creation is rare, `orgs` is a
   * handful of rows, and a cache keyed on the ambient org is a cache that has to
   * be invalidated when an org is created mid-process.
   */
  private async currentTagPrefix(): Promise<string> {
    const orgId = currentOrgIdOrDefault();
    const org = await this.knexUnscoped("orgs").where("id", orgId).first();
    return (org?.tag_prefix as string | undefined) ?? "";
  }

  /** Throws SqlDbTypeError for an SQL monitor whose `dbType` Kener does not support. */
  async insertMonitor(data: MonitorRecordInsert): Promise<number[]> {
<<<<<<< HEAD
    return await this.table("monitors").insert({
=======
    if (hasRefusedDbType(data)) throw new SqlDbTypeError();
    return await this.knex("monitors").insert({
>>>>>>> 647f20ce842d427c3b99e35695b11a142f0402c0
      tag: data.tag,
      // I3e. Absent from this whitelist until now, so every monitor created
      // through the admin since that migration was written with a null slug -
      // and the public page hands the browser the *slug*, not the tag. The
      // migration's one-time backfill is the only thing that had ever set it.
      //
      // Defaulted through `slugFromTag` rather than straight from `tag`, because
      // `tag` carries the org's prefix and the slug must not: a monitor created
      // through the admin in an org with `tag_prefix = "postiz"` was getting
      // `slug = "postiz_earth"`, and its public URL read
      // `/o/postiz/monitors/postiz_earth`. A no-op on the default org, whose
      // prefix is empty.
      slug: data.slug ?? slugFromTag(data.tag, await this.currentTagPrefix()),
      name: data.name,
      description: data.description,
      image: data.image,
      cron: data.cron,
      default_status: data.default_status,
      status: data.status,
      category_name: data.category_name,
      monitor_type: data.monitor_type,
      // Also missing from the whitelist, and `CloneMonitor` has always passed
      // both - so a cloned monitor silently lost its triggers.
      down_trigger: data.down_trigger,
      degraded_trigger: data.degraded_trigger,
      type_data: data.type_data,
      day_degraded_minimum_count: data.day_degraded_minimum_count,
      day_down_minimum_count: data.day_down_minimum_count,
      confirmation_threshold: clampConfirmationThreshold(data.confirmation_threshold),
      include_degraded_in_downtime: data.include_degraded_in_downtime,
      is_hidden: data.is_hidden || "NO",
      monitor_settings_json: data.monitor_settings_json,
      created_at: this.knexUnscoped.fn.now(),
      updated_at: this.knexUnscoped.fn.now(),
      external_url: data.external_url,
    });
  }

  /**
   * Throws SqlDbTypeError like insertMonitor, except when the row is already an SQL monitor with the same `dbType`:
   * a monitor that an older version saved can still be paused, hidden and renamed. SqlCall refuses to run it.
   */
  async updateMonitor(data: MonitorRecord): Promise<number> {
<<<<<<< HEAD
    return await this.table("monitors")
=======
    if (hasRefusedDbType(data)) {
      const stored: TypedMonitor | undefined = await this.knex("monitors").where({ id: data.id }).first();
      const isUnchanged = stored?.monitor_type === "SQL" && isDeepStrictEqual(dbTypeOf(stored), dbTypeOf(data));
      if (!isUnchanged) throw new SqlDbTypeError();
    }
    return await this.knex("monitors")
>>>>>>> 647f20ce842d427c3b99e35695b11a142f0402c0
      .where({ id: data.id })
      .update({
        tag: data.tag,
        name: data.name,
        description: data.description,
        image: data.image,
        cron: data.cron,
        default_status: data.default_status,
        status: data.status,
        category_name: data.category_name,
        monitor_type: data.monitor_type,
        type_data: data.type_data,
        day_degraded_minimum_count: data.day_degraded_minimum_count,
        day_down_minimum_count: data.day_down_minimum_count,
        confirmation_threshold: clampConfirmationThreshold(data.confirmation_threshold),
        include_degraded_in_downtime: data.include_degraded_in_downtime,
        is_hidden: data.is_hidden,
        monitor_settings_json: data.monitor_settings_json,
<<<<<<< HEAD
        updated_at: this.knexUnscoped.fn.now(),
=======
        updated_at: this.knex.fn.now(),
>>>>>>> 647f20ce842d427c3b99e35695b11a142f0402c0
        external_url: data.external_url,
      });
  }

  async updateMonitorTrigger(data: {
    id: number;
    down_trigger: string | null;
    degraded_trigger: string | null;
  }): Promise<number> {
    return await this.table("monitors").where({ id: data.id }).update({
      down_trigger: data.down_trigger,
      degraded_trigger: data.degraded_trigger,
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  /**
   * Moves one monitor into a category, or out of every category.
   *
   * `null` means uncategorised, which the public page collects into a final
   * "Other" section. An empty string is normalised to `null` by the caller, so
   * that `""` and `"   "` and absent are one case by the time they are stored -
   * otherwise a category named `""` appears in the grouping as a nameless
   * section nobody can select.
   */
  async setMonitorCategory(tag: string, categoryName: string | null): Promise<number> {
    return await this.table("monitors")
      .where({ tag })
      .update({ category_name: categoryName, updated_at: this.knexUnscoped.fn.now() });
  }

  /**
   * Renames a category across every monitor holding it, or clears it.
   *
   * One statement rather than a read-then-loop: a rename that half-applied would
   * split one section into two on the public page, and the two halves would look
   * like a deliberate grouping rather than a failure.
   */
  async recategoriseMonitors(fromCategory: string, toCategory: string | null): Promise<number> {
    return await this.table("monitors")
      .where({ category_name: fromCategory })
      .update({ category_name: toCategory, updated_at: this.knexUnscoped.fn.now() });
  }

  async getMonitors(data: MonitorFilter): Promise<MonitorRecord[]> {
    let query = this.table("monitors").whereRaw("1=1");
    if (!!data.status) {
      query = query.andWhere("status", data.status);
    }
    if (!!data.is_hidden) {
      query = query.andWhere("is_hidden", data.is_hidden);
    }
    if (data.category_name && data.category_name !== "All Categories") {
      query = query.andWhere("category_name", data.category_name);
    }
    if (!!data.id) {
      query = query.andWhere("id", data.id);
    }
    if (!!data.monitor_type) {
      query = query.andWhere("monitor_type", data.monitor_type);
    }
    if (!!data.tag) {
      query = query.andWhere("tag", data.tag);
    }
    if (!!data.tags) {
      query = query.andWhere((builder: KnexType.QueryBuilder) => {
        builder.whereIn("tag", data.tags as string[]);
      });
    }
    if (!!data.search) {
      const term = `%${data.search}%`;
      query = query.andWhere((builder: KnexType.QueryBuilder) => {
        builder.where("name", "like", term).orWhere("tag", "like", term);
      });
    }
    return await query.orderBy("id", "desc");
  }

  async getMonitorByTag(tag: string): Promise<MonitorRecord | undefined> {
    return await this.table("monitors").where("tag", tag).first();
  }

  /**
   * The monitor with this per-org slug (I3e).
   *
   * `tag` is the physical key - globally unique, and the thing that appears in
   * `monitoring_data`, Redis keys and BullMQ job ids - while `slug` is the name a
   * tenant chose and the one that belongs in a public URL. For the default org
   * the two are identical, which is what makes every existing badge, embed and
   * monitor URL keep working unchanged.
   *
   * Org-scoped like everything else here, so two orgs may both have `api`.
   */
  async getMonitorBySlug(slug: string): Promise<MonitorRecord | undefined> {
    return await this.table("monitors").where("slug", slug).first();
  }

  /** The batch form, for an endpoint that resolves up to a hundred names at once. */
  async getMonitorsBySlugs(slugs: string[]): Promise<MonitorRecord[]> {
    if (slugs.length === 0) return [];
    return await this.table("monitors").whereIn("slug", slugs);
  }

  async deleteMonitorsByTag(tag: string): Promise<number> {
    return await this.table("monitors").where("tag", tag).del();
  }
}

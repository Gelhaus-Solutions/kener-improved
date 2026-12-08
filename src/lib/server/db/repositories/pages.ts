import { BaseRepository } from "./base.js";
import { GetDbType } from "../../tool.js";
import type { PageRecord, PageRecordInsert, PageMonitorRecord, PageMonitorRecordInsert } from "../../types/db.js";

/**
 * KENER-63. The page password hash never leaves this repository on a page row:
 * page rows travel into public page data, admin screens and audit snapshots.
 * `has_access_password` says whether there is one.
 */
function withoutSecret(row: PageRecord | undefined): PageRecord | undefined {
  if (!row) return row;
  const { access_password_hash, ...rest } = row;
  return { ...rest, has_access_password: !!access_password_hash };
}

/**
 * Repository for pages and page monitors operations
 */
export class PagesRepository extends BaseRepository {
  // ============ Pages ============

  async createPage(data: PageRecordInsert): Promise<PageRecord> {
    const dbType = GetDbType();
    const insertData = {
      page_path: data.page_path,
      page_title: data.page_title,
      page_header: data.page_header,
      page_subheader: data.page_subheader,
      page_logo: data.page_logo,
      page_settings_json: data.page_settings_json,
      created_at: this.knexUnscoped.fn.now(),
      updated_at: this.knexUnscoped.fn.now(),
    };

    if (dbType === "postgresql") {
      const result = await this.table("pages").insert(insertData).returning("*");
      const page = Array.isArray(result) ? result[0] : result;
      return page;
    }

    const result = await this.table("pages").insert(insertData);
    const insertedId = result[0];
    const id = typeof insertedId === "object" ? (insertedId as { id: number }).id : insertedId;
    return (await this.getPageById(id))!;
  }

  async getPageById(id: number): Promise<PageRecord | undefined> {
    return withoutSecret(await this.table("pages").where("id", id).first());
  }

  async getPageByPath(page_path: string): Promise<PageRecord | undefined> {
    return withoutSecret(await this.table("pages").where("page_path", page_path).first());
  }

  async getAllPages(): Promise<PageRecord[]> {
    return ((await this.table("pages").orderBy("id", "asc")) as PageRecord[]).map((row) => withoutSecret(row)!);
  }

  /** KENER-63: the page password hash, which no other getter returns. */
  async getPageAccessSecret(id: number): Promise<string | null> {
    const row = (await this.table("pages").select("access_password_hash").where("id", id).first()) as
      | { access_password_hash: string | null }
      | undefined;
    return row?.access_password_hash ?? null;
  }

  /** KENER-63: the access columns, written only through `SetPageAccess`. */
  async updatePageAccess(
    id: number,
    data: {
      visibility: string;
      access_password_hash?: string | null;
      access_password_expires_at: number | null;
      access_cidrs: string | null;
      bumpEpoch: boolean;
    },
  ): Promise<void> {
    const { bumpEpoch, ...columns } = data;
    await this.table("pages")
      .where("id", id)
      .update({ ...columns, updated_at: this.knexUnscoped.fn.now() });
    if (bumpEpoch) await this.table("pages").where("id", id).increment("access_epoch", 1);
  }

  /**
   * KENER-63: the pages that are not public, for the per-request access
   * decision. The hash itself stays behind; only whether there is one comes out.
   */
  async getGatedPages(): Promise<PageRecord[]> {
    const rows = (await this.table("pages").whereNot("visibility", "PUBLIC").orderBy("id", "asc")) as PageRecord[];
    return rows.map((row) => withoutSecret(row)!);
  }

  /** Every page's monitors, as (page, tag) pairs, for the private-monitor rule. */
  async getPageMonitorMemberships(): Promise<{ page_id: number; monitor_tag: string }[]> {
    const rows = (await this.table("pages_monitors").select("page_id", "monitor_tag")) as {
      page_id: unknown;
      monitor_tag: string;
    }[];
    return rows.map((r) => ({ page_id: Number(r.page_id), monitor_tag: r.monitor_tag }));
  }

  async updatePage(id: number, data: Partial<PageRecordInsert>): Promise<number> {
    return await this.table("pages")
      .where("id", id)
      .update({
        ...data,
        updated_at: this.knexUnscoped.fn.now(),
      });
  }

  async deletePage(id: number): Promise<number> {
    return await this.table("pages").where("id", id).del();
  }

  // ============ Pages Monitors ============

  async addMonitorToPage(data: PageMonitorRecordInsert): Promise<void> {
    await this.table("pages_monitors").insert({
      page_id: data.page_id,
      monitor_tag: data.monitor_tag,
      monitor_settings_json: data.monitor_settings_json,
      position: data.position ?? 0,
      created_at: this.knexUnscoped.fn.now(),
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  async removeMonitorFromPage(page_id: number, monitor_tag: string): Promise<number> {
    return await this.table("pages_monitors").where({ page_id, monitor_tag }).del();
  }

  async getPageMonitors(page_id: number): Promise<PageMonitorRecord[]> {
    return await this.table("pages_monitors").where("page_id", page_id).orderBy("position", "asc");
  }

  async getActivePageMonitors(page_id: number, includeHidden = false): Promise<PageMonitorRecord[]> {
    const query = this.table("pages_monitors")
      .join("monitors", "pages_monitors.monitor_tag", "monitors.tag")
      .where("pages_monitors.page_id", page_id)
      .andWhere("monitors.status", "ACTIVE");
    if (!includeHidden) {
      query.andWhere("monitors.is_hidden", "NO");
    }
    return await query.orderBy("pages_monitors.position", "asc").select("pages_monitors.*");
  }

  async getPagesByMonitorTag(monitor_tag: string): Promise<PageMonitorRecord[]> {
    return await this.table("pages_monitors").where("monitor_tag", monitor_tag);
  }

  async updatePageMonitorSettings(
    page_id: number,
    monitor_tag: string,
    monitor_settings_json: string | null,
  ): Promise<number> {
    return await this.table("pages_monitors").where({ page_id, monitor_tag }).update({
      monitor_settings_json,
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  async monitorExistsOnPage(page_id: number, monitor_tag: string): Promise<boolean> {
    const result = await this.table("pages_monitors").where({ page_id, monitor_tag }).first();
    return !!result;
  }

  async deletePageMonitorsByTag(monitor_tag: string): Promise<number> {
    return await this.table("pages_monitors").where({ monitor_tag }).del();
  }

  async deletePageMonitorsByPageId(page_id: number): Promise<number> {
    return await this.table("pages_monitors").where({ page_id }).del();
  }

  async updatePageMonitorPositions(
    page_id: number,
    monitorPositions: { monitor_tag: string; position: number }[],
  ): Promise<void> {
    await this.knexUnscoped.transaction(async (trx) => {
      for (const mp of monitorPositions) {
        await trx("pages_monitors")
          .where({ page_id, monitor_tag: mp.monitor_tag })
          .update({ position: mp.position, updated_at: trx.fn.now() });
      }
    });
  }
}

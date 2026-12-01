import { BaseRepository, type TriggerFilter } from "./base.js";
import type { TriggerRecord, TriggerRecordInsert } from "../../types/db.js";

/**
 * Repository for triggers. The name is from when it also held the v1 monitor_alerts table (dropped by Z12).
 */
export class AlertsRepository extends BaseRepository {
  // ============ Triggers ============

  async createNewTrigger(data: TriggerRecordInsert): Promise<number[]> {
    return await this.table("triggers").insert({
      name: data.name,
      trigger_type: data.trigger_type,
      trigger_status: data.trigger_status,
      trigger_meta: data.trigger_meta,
      trigger_desc: data.trigger_desc,
      created_at: this.knexUnscoped.fn.now(),
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  async updateTrigger(data: TriggerRecord): Promise<number> {
    return await this.table("triggers").where({ id: data.id }).update({
      name: data.name,
      trigger_type: data.trigger_type,
      trigger_status: data.trigger_status,
      trigger_desc: data.trigger_desc,
      trigger_meta: data.trigger_meta,
      updated_at: this.knexUnscoped.fn.now(),
    });
  }

  async getTriggers(data: TriggerFilter): Promise<TriggerRecord[]> {
    let query = this.table("triggers").whereRaw("1=1");
    if (!!data.status) {
      query = query.andWhere("trigger_status", data.status);
    }
    if (!!data.id) {
      query = query.andWhere("id", data.id);
    }
    return await query.orderBy("id", "desc");
  }

  async getTriggerByID(id: number): Promise<TriggerRecord | undefined> {
    return await this.table("triggers").where("id", id).first();
  }
  //get by ids
  async getTriggersByIDs(ids: number[]): Promise<TriggerRecord[]> {
    return await this.table("triggers").whereIn("id", ids);
  }

  async deleteTrigger(id: number): Promise<number> {
    // First delete any references in monitor_alerts_config_triggers
    await this.table("monitor_alerts_config_triggers").where("trigger_id", id).del();
    // Then delete the trigger itself
    return await this.table("triggers").where("id", id).del();
  }
}

import type { Knex } from "knex";

// Z12. The v1 `monitor_alerts` table (20250111153517_init) was superseded by
// monitor_alerts_v2. Its last reader, the incident list's auto-created badge,
// now reads monitor_alerts_v2.incident_id, and nothing has written it since v2.
//
// Rows are archived rather than deleted, as Z7 did for the v1 subscriber tables:
// the archive is created only when there is something to put in it, and a later
// migration drops it a release after this one ships.
const TABLE = "monitor_alerts";
const ARCHIVE_TABLE = "monitor_alerts_archive_v1";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TABLE))) {
    console.log("v1 monitor_alerts: not present, nothing to drop");
    return;
  }

  const rows = await knex(TABLE).select("*");
  if (rows.length > 0) {
    if (!(await knex.schema.hasTable(ARCHIVE_TABLE))) {
      await knex.schema.createTable(ARCHIVE_TABLE, (table) => {
        table.increments("id").primary();
        // Text rather than json: the three dialects disagree on json, and nothing queries into this.
        table.text("row_json").notNullable();
        table.timestamp("archived_at").defaultTo(knex.fn.now());
      });
    }
    // Chunked: SQLite caps bound variables per statement.
    await knex.batchInsert(
      ARCHIVE_TABLE,
      rows.map((row) => ({ row_json: JSON.stringify(row) })),
      200,
    );
    console.log(`v1 monitor_alerts: archived ${rows.length} row(s) into ${ARCHIVE_TABLE}`);
  } else {
    console.log("v1 monitor_alerts: empty, dropping without an archive");
  }

  await knex.schema.dropTableIfExists(TABLE);
}

export async function down(knex: Knex): Promise<void> {
  // The schema as 20250111153517_init created it. Rows are not restored: they are in
  // monitor_alerts_archive_v1 when there were any, and nothing reads this table.
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (table) => {
    table.increments("id").primary();
    table.string("monitor_tag", 255).notNullable();
    table.string("monitor_status", 255).notNullable();
    table.string("alert_status", 255).notNullable();
    table.integer("health_checks").notNullable();
    table.integer("incident_number").defaultTo(0);
    table.timestamp("created_at").defaultTo(knex.fn.now());
    table.timestamp("updated_at").defaultTo(knex.fn.now());
    table.index(["monitor_tag", "created_at"], "idx_monitor_tag_created_at");
  });
}

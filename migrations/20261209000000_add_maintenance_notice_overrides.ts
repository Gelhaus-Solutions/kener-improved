import type { Knex } from "knex";

// KENER-82. A maintenance can turn its start and end notices on or off for
// itself: YES, NO, or null to follow the site setting.

const COLUMNS = ["notify_started", "notify_ended"];

export async function up(knex: Knex): Promise<void> {
  for (const column of COLUMNS) {
    if (!(await knex.schema.hasColumn("maintenances", column))) {
      await knex.schema.alterTable("maintenances", (table) => {
        table.string(column, 3).nullable();
      });
    }
  }
}

export async function down(knex: Knex): Promise<void> {
  for (const column of COLUMNS) {
    if (await knex.schema.hasColumn("maintenances", column)) {
      await knex.schema.alterTable("maintenances", (table) => {
        table.dropColumn(column);
      });
    }
  }
}

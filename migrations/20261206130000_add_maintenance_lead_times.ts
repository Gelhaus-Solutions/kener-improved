import type { Knex } from "knex";

// KENER-82. A maintenance can carry its own reminder lead times (a JSON list of
// minutes, null for the site default), and each occurrence remembers the
// smallest lead it has already been reminded at, so every lead fires once.

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn("maintenances", "reminder_lead_times"))) {
    await knex.schema.alterTable("maintenances", (table) => {
      table.string("reminder_lead_times", 255).nullable();
    });
  }
  if (!(await knex.schema.hasColumn("maintenances_events", "last_reminder_lead"))) {
    await knex.schema.alterTable("maintenances_events", (table) => {
      table.integer("last_reminder_lead").nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn("maintenances_events", "last_reminder_lead")) {
    await knex.schema.alterTable("maintenances_events", (table) => {
      table.dropColumn("last_reminder_lead");
    });
  }
  if (await knex.schema.hasColumn("maintenances", "reminder_lead_times")) {
    await knex.schema.alterTable("maintenances", (table) => {
      table.dropColumn("reminder_lead_times");
    });
  }
}

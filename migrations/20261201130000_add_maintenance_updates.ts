import type { Knex } from "knex";

// KENER-160. Progress posts on one maintenance occurrence, shown on its public
// page and mailed to subscribers. The status is the occurrence's at posting
// time, recorded rather than typed by the poster.

const TABLE = "maintenance_updates";

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(TABLE)) return;

  await knex.schema.createTable(TABLE, (table) => {
    table.increments("id").primary();
    table.integer("org_id").notNullable();
    table.integer("maintenance_id").unsigned().notNullable();
    table.integer("maintenance_event_id").unsigned().notNullable();
    table.text("update_text").notNullable();
    table.string("event_status", 50).notNullable();
    table.integer("posted_at").notNullable();
    table.timestamp("created_at").defaultTo(knex.fn.now());
    table.timestamp("updated_at").defaultTo(knex.fn.now());

    table.foreign("maintenance_id").references("id").inTable("maintenances").onDelete("CASCADE");
    table.foreign("maintenance_event_id").references("id").inTable("maintenances_events").onDelete("CASCADE");

    table.index(["org_id"], "idx_maintenance_updates_org_id");
    table.index(["maintenance_event_id", "posted_at"], "idx_maintenance_updates_event_posted");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists(TABLE);
}

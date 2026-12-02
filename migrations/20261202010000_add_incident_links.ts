import type { Knex } from "knex";

// KENER-79 (C8). Related links on an incident: the postmortem, the tracker
// ticket, the vendor advisory. A link to an internal ticket must not reach the
// public page, so `is_public` defaults to NO and publishing one is explicit.

const TABLE = "incident_links";

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(TABLE)) return;

  await knex.schema.createTable(TABLE, (table) => {
    table.increments("id").primary();
    table.integer("org_id").notNullable();
    table.integer("incident_id").notNullable();
    table.string("label", 255).notNullable();
    table.string("url", 2048).notNullable();
    table.string("kind", 20).notNullable().defaultTo("OTHER");
    table.string("is_public", 5).notNullable().defaultTo("NO");
    table.timestamp("created_at").defaultTo(knex.fn.now());
    table.timestamp("updated_at").defaultTo(knex.fn.now());

    // Inline on a table being created, which is safe on every dialect.
    table.foreign("incident_id").references("id").inTable("incidents").onDelete("CASCADE");

    table.index(["org_id"], "idx_incident_links_org_id");
    table.index(["incident_id"], "idx_incident_links_incident_id");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists(TABLE);
}

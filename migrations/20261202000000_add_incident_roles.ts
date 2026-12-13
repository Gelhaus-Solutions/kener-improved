import type { Knex } from "knex";

// KENER-80 (C9). Who holds which role on an incident. Append-only: a handoff is
// a new row, so the current holder is the newest row per role and the rows
// before it are the handoff log. A row with a null user hands the role back.
const TABLE = "incident_roles";

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(TABLE)) return;

  await knex.schema.createTable(TABLE, (table) => {
    table.increments("id").primary();
    table.integer("org_id").notNullable();
    table.integer("incident_id").unsigned().notNullable();
    table.string("role", 32).notNullable();
    table.integer("user_id").nullable();
    /** UTC seconds. */
    table.integer("assigned_at").notNullable();
    table.integer("assigned_by_user_id").nullable();
    table.text("note").nullable();

    table.foreign("incident_id").references("id").inTable("incidents").onDelete("CASCADE");
    table.index(["incident_id", "role", "id"], "idx_incident_roles_incident_role");
    table.index(["org_id"], "idx_incident_roles_org_id");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists(TABLE);
}

import type { Knex } from "knex";

// KENER-69. The status pages a role's page writes are limited to. No rows for a
// role means every page of its org, so existing roles keep working unchanged.
//
// `page_id` deliberately has no foreign key. A cascade would remove the rows
// when the last page of a role is deleted, and no rows means every page: the
// delete would widen the role. `DeletePage` keeps the row and negates its
// `page_id`, so the column is signed.

const TABLE = "role_page_scope";

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(TABLE)) return;

  await knex.schema.createTable(TABLE, (table) => {
    table.integer("org_id").notNullable();
    table.string("roles_id", 100).notNullable().references("id").inTable("roles").onDelete("CASCADE");
    table.integer("page_id").notNullable();
    table.timestamp("created_at").defaultTo(knex.fn.now());

    table.primary(["roles_id", "page_id"]);
    table.index(["org_id"], "idx_role_page_scope_org_id");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists(TABLE);
}

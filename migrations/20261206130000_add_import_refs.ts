import type { Knex } from "knex";

// KENER-99. What an importer wrote, keyed by the source's own id, so running the
// same import again skips what exists instead of duplicating it.
//
// A table of its own rather than an `external_id` column on monitors, incidents,
// maintenances and pages: four upstream tables stay as upstream has them, and
// the next source (not only Statuspage) needs no further migration.

const TABLE = "import_refs";

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(TABLE)) return;

  await knex.schema.createTable(TABLE, (table) => {
    table.increments("id").primary();
    table.integer("org_id").notNullable();
    /** The kind of source, such as `statuspage`. */
    table.string("source", 32).notNullable();
    /** What the source row became: `component`, `group`, `incident`, `maintenance` or `page`. */
    table.string("kind", 32).notNullable();
    table.string("external_id", 128).notNullable();
    /** The row it became, for kinds keyed by id. */
    table.integer("local_id").nullable();
    /** The row it became, for kinds keyed by tag or path. */
    table.string("local_key", 255).nullable();
    table.timestamp("created_at").defaultTo(knex.fn.now());

    table.unique(["org_id", "source", "kind", "external_id"], { indexName: "import_refs_source_unique" });
    table.index(["org_id"], "idx_import_refs_org_id");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists(TABLE);
}

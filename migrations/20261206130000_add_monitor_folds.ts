import type { Knex } from "knex";

// B12d: the way back from folding a GROUP monitor into a multi-region service.
//
// A fold rewrites the parent (GROUP becomes MULTI_REGION, its member list and
// weights are gone) and hides its members. Nothing else keeps the old member
// list or the weights, so without this row a wrong fold can only be undone from
// a database restore. The row is the copy the unfold restores from.
//
// **Tags only, never ids**, matching `monitor_region_targets`: a tag is what
// every other table keys on and it never changes across a fold.
const TABLE = "monitor_folds";

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(TABLE)) return;

  await knex.schema.createTable(TABLE, (table) => {
    table.increments("id").primary();
    table.integer("org_id").nullable();

    // One fold per parent. A second fold of the same tag cannot happen anyway
    // (it is no longer a GROUP); the index makes that a fact about the data.
    table.string("parent_tag", 255).notNullable();

    // The parent as it was: type, type_data (members and weights), cron and the
    // thresholds the fold overwrote. JSON text.
    table.text("previous_parent").notNullable();

    // Each member as it was: tag, weight, region it was mapped to, whether it
    // was hidden. JSON text.
    table.text("previous_members").notNullable();

    table.timestamp("created_at").defaultTo(knex.fn.now());
    // UTC seconds. Past this the unfold is refused and the row is purged.
    table.integer("expires_at").notNullable();

    table.unique(["parent_tag"], { indexName: "uq_monitor_folds_parent" });
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists(TABLE);
}

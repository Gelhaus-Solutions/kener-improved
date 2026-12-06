import type { Knex } from "knex";

// E3: the list of addresses that said no.
//
// Unsubscribing deletes the subscriber (their address, their channels, their
// subscriptions). What it cannot delete is the fact that they said no, because an
// administrator's import file is the next thing that would put them back. So the
// one thing kept is a keyed hash of the address: enough to recognise it, not
// enough to read it or to contact anybody.
//
// A person who subscribes again themselves, with a code sent to their mailbox,
// has said yes after the no, and is taken off the list by that act.
const TABLE = "subscriber_suppressions";

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (table) => {
    table.increments("id").primary();
    table.integer("org_id").notNullable();
    // email | sms
    table.string("kind", 10).notNullable();
    table.string("identifier_hash", 64).notNullable();
    // unsubscribed | stop
    table.string("reason", 20).notNullable();
    table.timestamp("created_at").defaultTo(knex.fn.now());
    table.unique(["org_id", "kind", "identifier_hash"], { indexName: "subscriber_suppressions_org_kind_hash_unique" });
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists(TABLE);
}

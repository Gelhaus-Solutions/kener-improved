import type { Knex } from "knex";

// E2/E3: what a channel needs beyond an address.
//
// `subscriber_methods` already carries `method_type`, so a new channel is a new
// value there plus a sender. What it lacks is the state a lifecycle needs: when
// the address was confirmed, how it got onto the list, whether it bounces, and
// the signing secret of a webhook channel. All of it is per method, because the
// method is the thing that receives.
//
// Columns rather than JSON in `meta`: the admin list filters on them, and the
// bounce counter is incremented in a single statement.
const TABLE = "subscriber_methods";

export async function up(knex: Knex): Promise<void> {
  const add = async (column: string, build: (table: Knex.AlterTableBuilder) => void) => {
    if (await knex.schema.hasColumn(TABLE, column)) return;
    await knex.schema.alterTable(TABLE, build);
  };

  // When the holder proved they control the address. NULL for a method that was
  // added but never confirmed.
  await add("confirmed_at", (t) => t.timestamp("confirmed_at").nullable());
  // self | admin | import. Where the address on the list came from.
  await add("source", (t) => t.string("source", 20).notNullable().defaultTo("self"));
  // The lawful basis an admin named when adding the address without a
  // confirmation. NULL for everything that confirmed for itself.
  await add("lawful_basis", (t) => t.string("lawful_basis", 40).nullable());
  // Who added it, as the audit log would label them. Not a foreign key: the
  // account can be deleted and the fact of who added a person must survive.
  await add("added_by", (t) => t.string("added_by", 255).nullable());
  await add("bounce_count", (t) => t.integer("bounce_count").notNullable().defaultTo(0));
  await add("bounced_at", (t) => t.timestamp("bounced_at").nullable());
  await add("bounce_reason", (t) => t.string("bounce_reason", 500).nullable());
  // Sealed with secretBox. Only a webhook channel has one.
  await add("secret_encrypted", (t) => t.text("secret_encrypted").nullable());
  await add("consecutive_failures", (t) => t.integer("consecutive_failures").notNullable().defaultTo(0));

  // Every address on the list today got there through the one-time code or an
  // admin; both left it ACTIVE. Backfilling `confirmed_at` from creation keeps
  // "has this address been confirmed" answerable for the whole list, rather than
  // true only for rows created after this migration.
  await knex(TABLE).whereNull("confirmed_at").andWhere("status", "ACTIVE").update({ confirmed_at: knex.ref("created_at") });
}

export async function down(knex: Knex): Promise<void> {
  const columns = [
    "confirmed_at",
    "source",
    "lawful_basis",
    "added_by",
    "bounce_count",
    "bounced_at",
    "bounce_reason",
    "secret_encrypted",
    "consecutive_failures",
  ];
  for (const column of columns) {
    if (await knex.schema.hasColumn(TABLE, column)) {
      await knex.schema.alterTable(TABLE, (t) => t.dropColumn(column));
    }
  }
}

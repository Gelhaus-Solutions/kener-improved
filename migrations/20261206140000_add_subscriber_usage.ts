import type { Knex } from "knex";

// E2/E3: running counts of things that cost money or can be abused, per period and subject.
//
// SMS is the one channel that costs money per message, and the cost is set by
// whoever can make the instance send one. A spend cap and a per-number limit are
// only worth having if they are counted somewhere that survives a restart and is
// shared by every worker, so they are rows, not memory. The same table holds the
// limit on webhook handshakes, which make the server call a stranger's URL.
//
// One row per (organisation, period, subject): the period is an hour
// (`2026-12-06T10`), a day (`2026-12-06`) or a month (`2026-12`), the subject is
// `org` for the organisation's total, `number:<hash>` for one phone number or
// `handshake:<subscriber>`. A number is stored as a keyed hash: the count needs
// to recognise a number, not to know it.
const TABLE = "subscriber_usage";

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (table) => {
    table.increments("id").primary();
    table.integer("org_id").notNullable();
    table.string("period", 16).notNullable();
    table.string("subject", 80).notNullable();
    table.integer("used").notNullable().defaultTo(0);
    table.timestamp("updated_at").defaultTo(knex.fn.now());
    table.unique(["org_id", "period", "subject"], { indexName: "subscriber_usage_org_period_subject_unique" });
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists(TABLE);
}

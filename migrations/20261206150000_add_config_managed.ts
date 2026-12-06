import type { Knex } from "knex";

// KENER-97. A monitor or page declared in a configuration file (config-as-code) is
// marked `managed_by = 'config'`; the dashboard then refuses to edit it. `config_hash`
// is the SHA-256 of what the file declared, so a changed secret, which the API never
// reads back, still shows up as a difference.
const TABLES = ["monitors", "pages"];

export async function up(knex: Knex): Promise<void> {
  for (const table of TABLES) {
    if (!(await knex.schema.hasColumn(table, "managed_by"))) {
      await knex.schema.alterTable(table, (t) => {
        t.string("managed_by", 16).nullable();
      });
    }
    if (!(await knex.schema.hasColumn(table, "config_hash"))) {
      await knex.schema.alterTable(table, (t) => {
        t.string("config_hash", 64).nullable();
      });
    }
  }
}

export async function down(knex: Knex): Promise<void> {
  for (const table of TABLES) {
    for (const column of ["config_hash", "managed_by"]) {
      if (await knex.schema.hasColumn(table, column)) {
        await knex.schema.alterTable(table, (t) => {
          t.dropColumn(column);
        });
      }
    }
  }
}

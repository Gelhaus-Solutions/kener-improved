import type { Knex } from "knex";

// KENER-112. A probe agent can be a region of the Cloudflare Worker fleet instead
// of a daemon holding a socket.
//
// **Why columns on `probe_agents` rather than a second table.** Assignment,
// weight, the merge cascade and the region screen all already resolve through an
// agent row, so a fleet region that is one more agent inherits all of it. What
// differs is only how the check travels, and that is one column.
//
// `transport` is WS for every existing row, so nothing moves. `fleet_hint` is the
// Durable Object location hint a FLEET agent runs from and is null otherwise.
//
// `probe_fleet_config` is the one Worker an org talks to: its URL and the shared
// signing key. The key is **encrypted, not hashed**, because Kener signs every
// request with it and has to read it back, the same reason a webhook secret is.

const AGENTS = "probe_agents";
const CONFIG = "probe_fleet_config";

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(AGENTS)) {
    if (!(await knex.schema.hasColumn(AGENTS, "transport"))) {
      await knex.schema.alterTable(AGENTS, (table) => {
        table.string("transport", 16).notNullable().defaultTo("WS");
      });
    }
    if (!(await knex.schema.hasColumn(AGENTS, "fleet_hint"))) {
      await knex.schema.alterTable(AGENTS, (table) => {
        table.string("fleet_hint", 16).nullable();
      });
    }
  }

  if (!(await knex.schema.hasTable(CONFIG))) {
    await knex.schema.createTable(CONFIG, (table) => {
      table.increments("id").primary();
      // Defaulted so this runs against a live single-org install, matching every
      // other table added since I3a.
      table.integer("org_id").notNullable().defaultTo(1);
      table.text("url").notNullable();
      table.text("secret_encrypted").notNullable();
      table.string("secret_hint", 32).nullable();
      table.integer("created_at").notNullable();
      table.integer("updated_at").notNullable();

      // One Worker per org.
      table.unique(["org_id"], { indexName: "uq_probe_fleet_config_org" });
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists(CONFIG);
  if (await knex.schema.hasTable(AGENTS)) {
    if (await knex.schema.hasColumn(AGENTS, "fleet_hint")) {
      await knex.schema.alterTable(AGENTS, (table) => table.dropColumn("fleet_hint"));
    }
    if (await knex.schema.hasColumn(AGENTS, "transport")) {
      await knex.schema.alterTable(AGENTS, (table) => table.dropColumn("transport"));
    }
  }
}

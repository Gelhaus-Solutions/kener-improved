import type { Knex } from "knex";

// KENER-73 (B8). The status feeds of an org's own dependencies, and the
// incidents those feeds report: Atlassian Statuspage and Google Cloud.

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable("upstream_providers"))) {
    await knex.schema.createTable("upstream_providers", (table) => {
      table.increments("id").primary();
      table.integer("org_id").notNullable();
      table.string("name", 255).notNullable();
      table.string("kind", 30).notNullable().defaultTo("STATUSPAGE");
      table.string("feed_url", 2048).notNullable();
      table.string("is_active", 5).notNullable().defaultTo("YES");
      table.integer("last_polled_at").nullable();
      table.string("last_error", 500).nullable();
      table.string("etag", 255).nullable();
      table.string("last_modified", 64).nullable();
      table.timestamp("created_at").defaultTo(knex.fn.now());
      table.timestamp("updated_at").defaultTo(knex.fn.now());

      table.index(["org_id"], "idx_upstream_providers_org_id");
    });
  }

  if (!(await knex.schema.hasTable("upstream_incidents"))) {
    await knex.schema.createTable("upstream_incidents", (table) => {
      table.increments("id").primary();
      table.integer("org_id").notNullable();
      table.integer("provider_id").notNullable();
      table.string("external_id", 255).notNullable();
      table.string("name", 500).notNullable();
      table.string("status", 50).notNullable();
      table.string("impact", 50).notNullable();
      table.string("shortlink", 2048).nullable();
      table.integer("started_at").notNullable();
      table.integer("resolved_at").nullable();
      table.timestamp("created_at").defaultTo(knex.fn.now());
      table.timestamp("updated_at").defaultTo(knex.fn.now());

      table.foreign("provider_id").references("id").inTable("upstream_providers").onDelete("CASCADE");
      table.unique(["provider_id", "external_id"], { indexName: "uq_upstream_incidents_provider_external" });
      table.index(["org_id", "started_at"], "idx_upstream_incidents_org_started");
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("upstream_incidents");
  await knex.schema.dropTableIfExists("upstream_providers");
}

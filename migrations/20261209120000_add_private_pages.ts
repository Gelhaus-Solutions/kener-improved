import type { Knex } from "knex";

// KENER-63. Private status pages and the people who may read them.
//
// `pages.visibility` decides who may open a page: PUBLIC (anyone), PASSWORD (a
// shared page password, or an address on the page's own allowlist) or VIEWERS
// (a signed-in viewer granted the page). Admins of the org open every page.
//
// Viewers are not users. They never sign in to the dashboard, never hold a
// role and never appear in the admin user list, so they get their own tables
// and their own session table rather than a flag on `users` and `sessions`.
//
// `access_epoch` is bumped whenever the page password changes or the page
// stops taking one, which ends every browser the old password unlocked.

export async function up(knex: Knex): Promise<void> {
  const columns: [string, (t: Knex.AlterTableBuilder) => void][] = [
    ["visibility", (t) => t.string("visibility", 16).notNullable().defaultTo("PUBLIC")],
    ["access_password_hash", (t) => t.string("access_password_hash", 255).nullable()],
    ["access_password_expires_at", (t) => t.integer("access_password_expires_at").nullable()],
    ["access_epoch", (t) => t.integer("access_epoch").notNullable().defaultTo(0)],
    ["access_cidrs", (t) => t.text("access_cidrs").nullable()],
  ];
  for (const [name, add] of columns) {
    if (!(await knex.schema.hasColumn("pages", name))) {
      await knex.schema.alterTable("pages", (t) => add(t));
    }
  }

  if (!(await knex.schema.hasTable("page_viewers"))) {
    await knex.schema.createTable("page_viewers", (table) => {
      table.increments("id").primary();
      table.integer("org_id").notNullable().references("id").inTable("orgs").onDelete("CASCADE");
      table.string("email", 255).notNullable();
      table.string("name", 255).nullable();
      table.string("status", 16).notNullable().defaultTo("ACTIVE");
      // Bumped to end every session of this viewer: disabling, removing a page.
      table.integer("session_epoch").notNullable().defaultTo(0);
      // The one-time sign-in code, hashed; one live code per viewer.
      table.string("login_code_hash", 255).nullable();
      table.integer("login_code_expires_at").nullable();
      table.integer("login_code_attempts").notNullable().defaultTo(0);
      table.integer("last_seen_at").nullable();
      table.timestamp("created_at").defaultTo(knex.fn.now());
      table.timestamp("updated_at").defaultTo(knex.fn.now());

      table.unique(["org_id", "email"], { indexName: "uq_page_viewers_org_email" });
      table.index(["org_id"], "idx_page_viewers_org_id");
    });
  }

  if (!(await knex.schema.hasTable("page_viewer_pages"))) {
    await knex.schema.createTable("page_viewer_pages", (table) => {
      table.integer("org_id").notNullable();
      table.integer("viewer_id").unsigned().notNullable();
      table.integer("page_id").unsigned().notNullable();
      table.timestamp("created_at").defaultTo(knex.fn.now());

      table.primary(["viewer_id", "page_id"]);
      table.foreign("viewer_id").references("id").inTable("page_viewers").onDelete("CASCADE");
      table.foreign("page_id").references("id").inTable("pages").onDelete("CASCADE");
      table.index(["org_id"], "idx_page_viewer_pages_org_id");
      table.index(["page_id"], "idx_page_viewer_pages_page_id");
    });
  }

  if (!(await knex.schema.hasTable("viewer_sessions"))) {
    await knex.schema.createTable("viewer_sessions", (table) => {
      table.string("id", 64).primary();
      table.integer("org_id").notNullable();
      table.integer("viewer_id").unsigned().notNullable();
      table.integer("issued_at").notNullable();
      table.integer("last_seen_at").notNullable();
      table.integer("expires_at").notNullable();
      table.integer("revoked_at").nullable();
      table.integer("epoch").notNullable().defaultTo(0);
      table.string("ip", 64).nullable();
      table.string("user_agent", 512).nullable();
      table.timestamp("created_at").defaultTo(knex.fn.now());

      table.foreign("viewer_id").references("id").inTable("page_viewers").onDelete("CASCADE");
      table.index(["org_id"], "idx_viewer_sessions_org_id");
      table.index(["viewer_id", "revoked_at"], "idx_viewer_sessions_viewer_active");
      table.index(["expires_at"], "idx_viewer_sessions_expires_at");
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("viewer_sessions");
  await knex.schema.dropTableIfExists("page_viewer_pages");
  await knex.schema.dropTableIfExists("page_viewers");
  for (const name of [
    "access_cidrs",
    "access_epoch",
    "access_password_expires_at",
    "access_password_hash",
    "visibility",
  ]) {
    if (await knex.schema.hasColumn("pages", name)) {
      await knex.schema.alterTable("pages", (t) => t.dropColumn(name));
    }
  }
}

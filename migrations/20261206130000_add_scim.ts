import type { Knex } from "knex";

// KENER-166. SCIM 2.0 provisioning, per organisation.
//
// `scim_tokens`        one bearer token per org, stored as its HMAC. The token
//                      decides the org, so it is looked up across orgs.
// `scim_users`         which of an org's members the identity provider manages,
//                      with the userName and externalId it knows them by. Per
//                      org: `users` is one identity across every org, and two
//                      providers can name the same person differently.
// `scim_groups`        the provider's groups, mapped to roles by display name
//                      through `oidc_group_role_mappings`.
// `scim_group_members` who is in each group.
//
// `org_members.is_active` lets a provider deactivate a person in its own org
// without touching their access to any other org.

const TOKENS = "scim_tokens";
const USERS = "scim_users";
const GROUPS = "scim_groups";
const GROUP_MEMBERS = "scim_group_members";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TOKENS))) {
    await knex.schema.createTable(TOKENS, (table) => {
      table.increments("id").primary();
      table.integer("org_id").notNullable().references("id").inTable("orgs").onDelete("CASCADE");
      table.string("token_hash", 64).notNullable();
      table.string("token_hint", 16).notNullable();
      table.integer("created_by").nullable();
      table.integer("last_used_at").nullable();
      table.integer("created_at").notNullable();
      table.unique(["org_id"], { indexName: "scim_tokens_org_unique" });
      table.unique(["token_hash"], { indexName: "scim_tokens_token_hash_unique" });
    });
  }

  if (!(await knex.schema.hasTable(USERS))) {
    await knex.schema.createTable(USERS, (table) => {
      table.integer("org_id").notNullable().references("id").inTable("orgs").onDelete("CASCADE");
      table.integer("user_id").notNullable().references("id").inTable("users").onDelete("CASCADE");
      table.string("user_name", 255).notNullable();
      // userName is case-insensitive (RFC 7643 2.3.1), so uniqueness is on its lowercase form.
      table.string("user_name_key", 255).notNullable();
      table.string("external_id", 255).notNullable();
      table.integer("created_at").notNullable();
      table.integer("updated_at").notNullable();
      table.primary(["org_id", "user_id"]);
      table.unique(["org_id", "user_name_key"], { indexName: "scim_users_org_user_name_unique" });
      table.unique(["org_id", "external_id"], { indexName: "scim_users_org_external_id_unique" });
    });
  }

  if (!(await knex.schema.hasTable(GROUPS))) {
    await knex.schema.createTable(GROUPS, (table) => {
      table.increments("id").primary();
      table.integer("org_id").notNullable().references("id").inTable("orgs").onDelete("CASCADE");
      table.string("display_name", 255).notNullable();
      table.string("external_id", 255).nullable();
      table.integer("created_at").notNullable();
      table.integer("updated_at").notNullable();
      table.unique(["org_id", "display_name"], { indexName: "scim_groups_org_display_name_unique" });
    });
  }

  if (!(await knex.schema.hasTable(GROUP_MEMBERS))) {
    await knex.schema.createTable(GROUP_MEMBERS, (table) => {
      table.integer("org_id").notNullable().references("id").inTable("orgs").onDelete("CASCADE");
      table.integer("group_id").notNullable().references("id").inTable(GROUPS).onDelete("CASCADE");
      table.integer("user_id").notNullable().references("id").inTable("users").onDelete("CASCADE");
      table.primary(["group_id", "user_id"]);
      table.index(["org_id", "user_id"], "idx_scim_group_members_org_user");
    });
  }

  if (!(await knex.schema.hasColumn("org_members", "is_active"))) {
    await knex.schema.alterTable("org_members", (table) => {
      table.boolean("is_active").notNullable().defaultTo(true);
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn("org_members", "is_active")) {
    await knex.schema.alterTable("org_members", (table) => {
      table.dropColumn("is_active");
    });
  }
  await knex.schema.dropTableIfExists(GROUP_MEMBERS);
  await knex.schema.dropTableIfExists(GROUPS);
  await knex.schema.dropTableIfExists(USERS);
  await knex.schema.dropTableIfExists(TOKENS);
}

import type { Knex } from "knex";

// Each org brings its own identity provider, so an account's OIDC subject is
// only meaningful together with the issuer that issued it.
//
// `users.oidc_sub` was globally unique and was the whole lookup. That held while
// the instance had one provider. With one per org, a provider an org admin
// configured could assert any `sub` and sign in as the account another
// provider created. The key becomes (`oidc_issuer`, `oidc_sub`).
//
// Existing subjects all came from the single instance provider, so they are
// backfilled with its issuer as configured in the instance layer (org 0). Where
// there is none, they stay without an issuer and no provider can sign in to them
// any more; the person signs in with a password, or an admin links them again.
//
// The instance row itself is left in place: `oidcSettings` is now read from each
// org's own row only, so it is inert, and an operator who wants the same
// provider for an org enters it there.

const OLD_UNIQUE = "users_oidc_sub_unique";
const NEW_UNIQUE = "users_oidc_issuer_oidc_sub_unique";
const INSTANCE_ORG_ID = 0;

function isSqlite(knex: Knex): boolean {
  const client = knex.client.config.client;
  return client === "better-sqlite3" || client === "sqlite3";
}

function isPostgres(knex: Knex): boolean {
  const client = knex.client.config.client;
  return client === "pg" || client === "postgres" || client === "postgresql";
}

/** By name, so every step can be guarded rather than caught (Postgres cannot continue after a failed statement). */
async function indexExists(knex: Knex, table: string, name: string): Promise<boolean> {
  if (isSqlite(knex)) {
    return !!(await knex("sqlite_master").where({ type: "index", name }).first());
  }
  if (isPostgres(knex)) {
    const result = await knex.raw("select 1 from pg_indexes where indexname = ? limit 1", [name]);
    return result.rows.length > 0;
  }
  const result = await knex.raw(
    "select 1 from information_schema.statistics where table_schema = database() and table_name = ? and index_name = ? limit 1",
    [table, name],
  );
  const rows = Array.isArray(result) ? result[0] : result;
  return Array.isArray(rows) && rows.length > 0;
}

/** The instance provider's issuer, without a trailing slash, as the sign-in path compares it. */
async function instanceIssuer(knex: Knex): Promise<string | null> {
  if (!(await knex.schema.hasTable("site_data"))) return null;
  const query = knex("site_data").where({ key: "oidcSettings" });
  if (await knex.schema.hasColumn("site_data", "org_id")) query.where({ org_id: INSTANCE_ORG_ID });
  const row = await query.first();
  if (!row?.value) return null;
  try {
    const issuer = (JSON.parse(row.value) as { issuer_url?: unknown }).issuer_url;
    if (typeof issuer !== "string" || issuer.trim() === "") return null;
    return issuer.trim().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn("users", "oidc_issuer"))) {
    await knex.schema.alterTable("users", (table) => {
      table.string("oidc_issuer", 512).nullable();
    });
  }

  const issuer = await instanceIssuer(knex);
  if (issuer !== null) {
    await knex("users").whereNotNull("oidc_sub").whereNull("oidc_issuer").update({ oidc_issuer: issuer });
  }

  // New key first, old second: dying in between leaves the table over-constrained
  // (a rejected write) rather than under-constrained (a duplicate account).
  if (!(await indexExists(knex, "users", NEW_UNIQUE))) {
    await knex.schema.alterTable("users", (table) => {
      table.unique(["oidc_issuer", "oidc_sub"], { indexName: NEW_UNIQUE });
    });
  }
  if (await indexExists(knex, "users", OLD_UNIQUE)) {
    await knex.schema.alterTable("users", (table) => {
      table.dropUnique(["oidc_sub"], OLD_UNIQUE);
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  // Only reversible while no two providers share a subject, which is exactly
  // the state `up` started from.
  if (!(await indexExists(knex, "users", OLD_UNIQUE))) {
    await knex.schema.alterTable("users", (table) => {
      table.unique(["oidc_sub"], { indexName: OLD_UNIQUE });
    });
  }
  if (await indexExists(knex, "users", NEW_UNIQUE)) {
    await knex.schema.alterTable("users", (table) => {
      table.dropUnique(["oidc_issuer", "oidc_sub"], NEW_UNIQUE);
    });
  }
  // Not on SQLite, where dropping a column rebuilds the table and the rebuild
  // cascades into every table with a foreign key to `users`. A nullable column
  // nothing reads is harmless there.
  if (!isSqlite(knex) && (await knex.schema.hasColumn("users", "oidc_issuer"))) {
    await knex.schema.alterTable("users", (table) => {
      table.dropColumn("oidc_issuer");
    });
  }
}

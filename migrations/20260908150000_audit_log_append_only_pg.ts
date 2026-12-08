import type { Knex } from "knex";

// Tier 2, PostgreSQL only: make the audit log append-only at the database level.
//
// The application already refuses to update or delete (AuditRepository has no
// such method), but that is a promise the application makes about itself, and an
// audit log whose only protection is the code it audits is worth less. On
// Postgres we can take the privilege away outright.
//
// SQLite and MySQL keep application-level enforcement alone, which the tiered
// rule in AGENTS.md explicitly permits: the feature degrades rather than blocking
// the migration.
//
// Retention pruning goes through a SECURITY DEFINER function created here, so
// a role without DELETE can still prune.
//
// KENER-33: this used to REVOKE UPDATE, DELETE and TRUNCATE from current_user,
// the owner. That did nothing for a superuser, and for any other owner it broke
// the next migration that rewrites audit rows (phase 3's org_id backfill), so a
// fresh install as an ordinary role could not migrate at all. The privilege is
// now withheld from the app's own role instead (DATABASE_APP_URL), and the owner
// keeps its rights (an install that ran the old version gets them back in
// 20260908150500); see src/lib/server/db/rowLevelSecurity.ts.
const PRUNE_FN = "audit_log_prune";

export async function up(knex: Knex): Promise<void> {
  if (knex.client.config.client !== "pg") return;
  if (!(await knex.schema.hasTable("audit_log"))) return;

  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${PRUNE_FN}(cutoff_ts integer)
    RETURNS bigint
    LANGUAGE plpgsql
    SECURITY DEFINER
    AS $$
    DECLARE removed bigint;
    BEGIN
      DELETE FROM audit_log WHERE ts < cutoff_ts;
      GET DIAGNOSTICS removed = ROW_COUNT;
      RETURN removed;
    END;
    $$;
  `);
}

export async function down(knex: Knex): Promise<void> {
  if (knex.client.config.client !== "pg") return;
  if (!(await knex.schema.hasTable("audit_log"))) return;

  await knex.raw(`DROP FUNCTION IF EXISTS ${PRUNE_FN}(integer)`);
}

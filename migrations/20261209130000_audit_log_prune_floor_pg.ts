import type { Knex } from "knex";

// KENER-33, PostgreSQL only. `audit_log_prune` deleted whatever was older than
// the caller's cutoff, so the app role (which holds EXECUTE and no DELETE) could
// empty the audit log with `SELECT audit_log_prune(2147483647)`. It now never
// deletes a row younger than 30 days, measured by the database's clock, whatever
// the cutoff. Keep the floor equal to AUDIT_RETENTION_FLOOR_DAYS in
// src/lib/server/db/repositories/audit.ts.
//
// Signature, owner, EXECUTE grants, SECURITY DEFINER and the pinned search_path
// are unchanged (20261209120000); CREATE OR REPLACE keeps the grants.
//
// Safe on existing data: no row is read or written.
const PRUNE_FN = "audit_log_prune";
const FLOOR_DAYS = 30;

const FLOORED = `
    DECLARE removed bigint;
    BEGIN
      IF cutoff_ts IS NULL THEN
        RETURN 0;
      END IF;
      DELETE FROM audit_log
       WHERE ts < LEAST(cutoff_ts, floor(extract(epoch FROM now()))::integer - ${FLOOR_DAYS} * 86400);
      GET DIAGNOSTICS removed = ROW_COUNT;
      RETURN removed;
    END;
`;

// As 20261209120000 left it.
const UNFLOORED = `
    DECLARE removed bigint;
    BEGIN
      DELETE FROM audit_log WHERE ts < cutoff_ts;
      GET DIAGNOSTICS removed = ROW_COUNT;
      RETURN removed;
    END;
`;

async function replace(knex: Knex, body: string): Promise<void> {
  if (knex.client.config.client !== "pg") return;
  if (!(await knex.schema.hasTable("audit_log"))) return;

  const {
    rows: [schema],
  } = await knex.raw("SELECT quote_ident(current_schema()) AS ident");
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${PRUNE_FN}(cutoff_ts integer)
    RETURNS bigint
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = ${schema.ident}, pg_temp
    AS $$${body}$$;
  `);
}

export async function up(knex: Knex): Promise<void> {
  await replace(knex, FLOORED);
}

export async function down(knex: Knex): Promise<void> {
  await replace(knex, UNFLOORED);
}

import type { Knex } from "knex";

// KENER-33, PostgreSQL only. Hardens `audit_log_prune`, the SECURITY DEFINER
// function retention deletes through (20260908150000).
//
// It pins its search_path, which a SECURITY DEFINER function must: otherwise a
// role that can create objects earlier on the path decides what `audit_log`
// means inside the owner's privileges. And it is no longer executable by PUBLIC
// (a Postgres function's default); the app role gets EXECUTE at boot.
//
// What it deletes is unchanged: every org's rows older than the cutoff, because
// audit retention is the instance's setting, not an org's.
//
// Safe on existing data: no row is read or written.
const PRUNE_FN = "audit_log_prune";

const BODY = `
    DECLARE removed bigint;
    BEGIN
      DELETE FROM audit_log WHERE ts < cutoff_ts;
      GET DIAGNOSTICS removed = ROW_COUNT;
      RETURN removed;
    END;
`;

export async function up(knex: Knex): Promise<void> {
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
    AS $$${BODY}$$;
  `);
  await knex.raw(`REVOKE ALL ON FUNCTION ${PRUNE_FN}(integer) FROM PUBLIC`);
}

export async function down(knex: Knex): Promise<void> {
  if (knex.client.config.client !== "pg") return;
  if (!(await knex.schema.hasTable("audit_log"))) return;

  // As 20260908150000 creates it.
  await knex.raw(`
    CREATE OR REPLACE FUNCTION ${PRUNE_FN}(cutoff_ts integer)
    RETURNS bigint
    LANGUAGE plpgsql
    SECURITY DEFINER
    AS $$${BODY}$$;
  `);
  await knex.raw(`GRANT EXECUTE ON FUNCTION ${PRUNE_FN}(integer) TO PUBLIC`);
}

import type { Knex } from "knex";

// KENER-33, PostgreSQL only. Gives the owner back its own UPDATE, DELETE and
// TRUNCATE on audit_log.
//
// 20260908150000 used to revoke them from current_user. For a superuser that did
// nothing; for an ordinary owner it made phase 3 (20260909120000), which
// backfills audit_log.org_id, fail with "permission denied", so the install
// stopped there. Editing 20260908150000 fixes fresh installs only. An install
// already stuck has run it and retries phase 3 on every boot, so the grant has
// to land before phase 3: knex runs a pending migration with an earlier name
// first.
//
// A no-op everywhere else (a superuser, a fresh install). The app's own role,
// not the owner, is the one without these rights: see rowLevelSecurity.ts.
export async function up(knex: Knex): Promise<void> {
  if (knex.client.config.client !== "pg") return;
  if (!(await knex.schema.hasTable("audit_log"))) return;

  await knex.raw(`GRANT UPDATE, DELETE, TRUNCATE ON audit_log TO CURRENT_USER`);
}

export async function down(): Promise<void> {
  // Nothing to undo: revoking the owner's rights again is the bug this fixes.
}

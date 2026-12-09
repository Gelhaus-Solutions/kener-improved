import Knex from "knex";
import type { Knex as KnexType } from "knex";
import { hasRowLevelSecurity } from "./capabilities.js";
import { getOrgContext } from "./orgContext.js";
import { TENANT_TABLES } from "./tenantTables.js";

// KENER-33 (I3h). Postgres row-level security and an append-only audit log, as
// defence in depth behind `BaseRepository.table()`.
//
// The application filter stays the primary control and runs on every dialect.
// This is the second wall, for the failures the first cannot see: a bug in the
// wrapper, raw SQL against a tenant table, a future `knexUnscoped("monitors")`.
// With it on, a statement sent in one org's context gets no other org's rows,
// and cannot write into another org.
//
// **What it does not stop.** The policies trust `app.current_org`, and any
// statement on the app's connection may set that itself. SQL injection can
// therefore widen its own org first; this catches mistakes, not an attacker
// who already runs SQL. The audit log is different: there the app role lacks
// the privilege, and no statement on its connection can grant it back. It can
// still call `audit_log_prune`, so such SQL can delete rows older than 30 days
// early, whatever retention is set; it cannot touch younger rows.
//
// **Postgres only, and opt-in.** `KENER_POSTGRES_RLS=true` turns it on. SQLite
// and MySQL have no equivalent and keep application-level scoping alone; the flag
// is reported and ignored there.
//
// **Two roles.** `DATABASE_URL` stays the owner: migrations, seeds, partition DDL
// and the reconcile below run as it. `DATABASE_APP_URL`, when set, is a second,
// non-owner login the app's pools use for everything else. That role is granted
// row access to every table and only SELECT and INSERT on `audit_log`: no
// UPDATE, DELETE or TRUNCATE privilege exists for the connection serving
// requests. Retention deletes go through the owner's SECURITY DEFINER
// `audit_log_prune`, which the app role may call with any cutoff. The function
// deletes only rows older than that cutoff and never rows younger than 30 days
// (migrations/20261209130000_audit_log_prune_floor_pg.ts), so the log is
// append-only for its last 30 days, not for older rows.
//
// **How the org reaches the database.** Policies read the `app.current_org`
// setting. Knex pools connections and most repository calls are not in a
// transaction, so `SET LOCAL` would not hold; a request-wide transaction would
// hold a connection for the whole request. Instead each pooled connection's
// `query` is wrapped: before a statement runs, the setting is brought in line
// with the ambient org (orgContext.ts) by a session-level `set_config`, sent only
// when the value differs from what that connection already carries. pg queues a
// connection's statements in order, so the setting always lands first. A
// ROLLBACK can undo a `set_config` issued inside the transaction, so it marks
// the value unknown and the next statement sets it again.
//
//   no org context    ""   -> the policies match no row (fail closed)
//   runWithOrg(n)     "n"  -> org n only
//   runAcrossOrgs     "*"  -> every org, as the application already allows
//
// FORCE, which binds the tables' owner too, is set only when the app connects
// as the owner (no `DATABASE_APP_URL`). With an app role of its own, the owner
// stays exempt, so `pg_dump`, `psql` and migrations as the owner see every row.
// Owner connections from knexfile.ts start at "*" either way, so migrations and
// seeds still see every org under FORCE.

/** The session setting every policy reads. */
export const ORG_SETTING = "app.current_org";

/** The value that means "every org", set inside `runAcrossOrgs` and on owner connections. */
export const ALL_ORGS = "*";

/**
 * The policy name, versioned. Changing the expression below means a new
 * version: reconcile creates the new one and drops every older version, so a
 * boot never has to compare normalised expression text to know it is current.
 */
export const POLICY_NAME = "kener_org_isolation_v1";
const POLICY_PREFIX = "kener_org_isolation_";

/** Postgres' lock wait for the reconcile; a boot must not queue behind a long query forever. */
const RECONCILE_LOCK_TIMEOUT = "10s";

/** Whether `KENER_POSTGRES_RLS` asks for row-level security. Off unless set. */
export function rowLevelSecurityRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.KENER_POSTGRES_RLS ?? "")
    .trim()
    .toLowerCase();
  return raw === "true" || raw === "1";
}

/** The value `app.current_org` must carry for the current async context. */
export function currentOrgSettingValue(): string {
  const ctx = getOrgContext();
  if (!ctx) return "";
  if (ctx.system || ctx.orgId === null) return ALL_ORGS;
  return String(ctx.orgId);
}

interface PgQueryable {
  query: (...args: unknown[]) => unknown;
}

/**
 * Wraps one pg client so every statement runs with `app.current_org` set from
 * `value()` at the moment it is issued.
 */
export function bindOrgSetting(client: PgQueryable, value: () => string = currentOrgSettingValue): void {
  const original = client.query;
  // What this connection's setting holds, or undefined when it is not known.
  let applied: string | undefined;

  client.query = function (this: unknown, ...args: unknown[]) {
    const first = args[0] as { text?: unknown } | string | undefined;
    const text = typeof first === "string" ? first : first?.text;

    const wanted = value();
    if (wanted !== applied) {
      // Recorded first, so a failure reported synchronously is not overwritten.
      applied = wanted;
      // Callback form, so a failure is reported here rather than as an
      // unhandled rejection. A failed set leaves the value unknown; the
      // statement behind it fails too, on the same broken connection or
      // aborted transaction.
      original.call(
        client,
        { text: "select set_config($1, $2, false)", values: [ORG_SETTING, wanted] },
        (error: unknown) => {
          if (error) applied = undefined;
        },
      );
    }
    // ROLLBACK and ROLLBACK TO SAVEPOINT revert a set_config issued since.
    if (typeof text === "string" && /^\s*rollback\b/i.test(text)) applied = undefined;

    return original.apply(client, args);
  };
}

type AfterCreate = (connection: PgQueryable, done: (error: Error | null, connection: PgQueryable) => void) => void;

/** A pool `afterCreate` that starts a connection at `value` (owner connections: "*"). */
export function startConnectionsAt(value: string): AfterCreate {
  return (connection, done) => {
    Promise.resolve(connection.query("select set_config($1, $2, false)", [ORG_SETTING, value]))
      .then(() => done(null, connection))
      .catch((error: Error) => done(error, connection));
  };
}

interface AppKnexEnv {
  DATABASE_URL?: string;
  DATABASE_APP_URL?: string;
  KENER_POSTGRES_RLS?: string;
}

/**
 * The connection config the application's own pools use (db.ts).
 *
 * On Postgres it connects as `DATABASE_APP_URL` when that is set, and with
 * row-level security on, every connection starts at "" (no rows) and follows the
 * ambient org from then on. Everything else is returned unchanged.
 */
export function appKnexConfig<T extends object | null>(config: T, env: AppKnexEnv = process.env): T {
  if (!config) return config;
  const cfg = config as unknown as {
    client?: string;
    connection?: unknown;
    pool?: Record<string, unknown>;
  };
  if (cfg.client !== "pg") return config;

  const appUrl = env.DATABASE_APP_URL?.trim();
  const rls = rowLevelSecurityRequested(env as NodeJS.ProcessEnv);
  if (!appUrl && !rls) return config;

  const next = { ...cfg, pool: { ...(cfg.pool ?? {}) } };
  if (appUrl && cfg.connection && typeof cfg.connection === "object") {
    next.connection = { ...(cfg.connection as Record<string, unknown>), connectionString: appUrl };
  }
  if (rls) {
    const start = startConnectionsAt("");
    next.pool.afterCreate = ((connection, done) => {
      start(connection, (error, conn) => {
        if (!error) bindOrgSetting(conn);
        done(error, conn);
      });
    }) satisfies AfterCreate;
  }
  return next as unknown as T;
}

/**
 * The owner connection for DDL the app role may not run (partition maintenance),
 * or null when the app already connects as the owner.
 */
export function ownerKnexConfig<T extends object | null>(config: T, env: AppKnexEnv = process.env): T | null {
  if (!config || !env.DATABASE_APP_URL?.trim()) return null;
  const cfg = config as unknown as { client?: string; pool?: Record<string, unknown> };
  if (cfg.client !== "pg") return null;
  return { ...cfg, pool: { ...(cfg.pool ?? {}), min: 0, max: 1 } } as unknown as T;
}

/** The login a Postgres URL names, or null. */
export function roleFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const name = decodeURIComponent(new URL(url).username);
    return name || null;
  } catch {
    return null;
  }
}

/**
 * Org-owned tables without an `org_id`: each row belongs to its parent's org.
 * Their policy admits a row only while its parent row is visible, and the
 * parent's own policy decides that.
 */
export const CHILD_TABLES: ReadonlyMap<string, { parent: string; column: string }> = new Map([
  ["webhook_endpoint_events", { parent: "webhook_endpoints", column: "endpoint_id" }],
  ["webhook_endpoint_scopes", { parent: "webhook_endpoints", column: "endpoint_id" }],
]);

function parentVisible(table: string): string | null {
  const child = CHILD_TABLES.get(table);
  if (!child) return null;
  return `(EXISTS (SELECT 1 FROM "${child.parent}" p WHERE p.id = "${table}"."${child.column}"))`;
}

/** USING: the current org's rows, every row under "*", nothing with no org. */
export function policyUsing(table: string): string {
  const viaParent = parentVisible(table);
  if (viaParent) return viaParent;
  const setting = `current_setting('${ORG_SETTING}', true)`;
  const own = `org_id = NULLIF(NULLIF(${setting}, ''), '${ALL_ORGS}')::integer`;
  // Region 0, the merged verdict, belongs to the instance and carries no org.
  // Readable from every org, as the constant it is; never writable but under "*".
  const instanceRow = table === "regions" ? " OR org_id IS NULL" : "";
  return `(${setting} = '${ALL_ORGS}' OR ${own}${instanceRow})`;
}

/** WITH CHECK: a row may only be written into the current org, or anywhere under "*". */
export function policyCheck(table: string): string {
  const viaParent = parentVisible(table);
  if (viaParent) return viaParent;
  const setting = `current_setting('${ORG_SETTING}', true)`;
  return `(${setting} = '${ALL_ORGS}' OR org_id = NULLIF(NULLIF(${setting}, ''), '${ALL_ORGS}')::integer)`;
}

export interface ReconcileResult {
  enabled: boolean;
  /** Whether the owner is bound too: only when the app connects as the owner. */
  forced: boolean;
  tables: string[];
  changed: string[];
  grantedTo: string | null;
}

/**
 * Brings the database in line with the flag. Runs as the owner (scripts/main.ts),
 * after migrations, on every boot, and changes nothing when nothing differs.
 *
 * With the flag on: every tenant table that exists with an `org_id`, and every
 * child table in `CHILD_TABLES`, gets the current policy and ENABLE. FORCE only
 * when the app connects as the owner (no app role, or one naming the owner):
 * without it the owner bypasses every policy. With an app role of its own, the
 * owner stays exempt, so a `pg_dump` as the owner keeps working unchanged.
 * With the flag off: RLS is disabled again and the policies stay, inert.
 *
 * With `appRole` (from `DATABASE_APP_URL`): that role gets row access to every
 * table and sequence, and only SELECT and INSERT on `audit_log`.
 *
 * One transaction, with a lock timeout, so a boot either applies all of it or
 * none of it, and never waits indefinitely behind a long query.
 */
export async function reconcileRowLevelSecurity(
  owner: KnexType,
  options: { enabled: boolean; appRole: string | null },
): Promise<ReconcileResult> {
  return await owner.transaction(async (trx) => {
    await trx.raw(`SET LOCAL lock_timeout = '${RECONCILE_LOCK_TIMEOUT}'`);

    const {
      rows: [me],
    } = await trx.raw(`SELECT current_user AS name`);
    const force = options.enabled && (!options.appRole || options.appRole === me.name);

    const { rows: found } = await trx.raw(
      `SELECT c.relname AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
              EXISTS (SELECT 1 FROM pg_attribute a
                       WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped) AS has_org
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND c.relname = ANY(?)`,
      [[...TENANT_TABLES, ...CHILD_TABLES.keys()]],
    );
    const rows = found as Array<{ table: string; enabled: boolean; forced: boolean; has_org: boolean }>;
    const present = new Set(rows.map((r) => r.table));
    const state = new Map(
      rows
        .filter((r) => {
          const child = CHILD_TABLES.get(r.table);
          return child ? present.has(child.parent) : r.has_org;
        })
        .map((r) => [r.table, r]),
    );

    const { rows: policyRows } = await trx.raw(
      `SELECT tablename AS table, policyname AS name FROM pg_policies
        WHERE schemaname = current_schema() AND policyname LIKE ?`,
      [`${POLICY_PREFIX}%`],
    );
    const policies = new Map<string, Set<string>>();
    for (const row of policyRows as Array<{ table: string; name: string }>) {
      if (!policies.has(row.table)) policies.set(row.table, new Set());
      policies.get(row.table)!.add(row.name);
    }

    const changed: string[] = [];
    const tables = [...state.keys()].sort();
    for (const table of tables) {
      const current = state.get(table)!;
      const names = policies.get(table) ?? new Set<string>();
      let touched = false;

      if (options.enabled) {
        if (!names.has(POLICY_NAME)) {
          await trx.raw(
            `CREATE POLICY ?? ON ?? AS PERMISSIVE FOR ALL TO PUBLIC USING ${policyUsing(table)} WITH CHECK ${policyCheck(table)}`,
            [POLICY_NAME, table],
          );
          touched = true;
        }
        for (const stale of names) {
          if (stale === POLICY_NAME) continue;
          await trx.raw(`DROP POLICY ?? ON ??`, [stale, table]);
          touched = true;
        }
        if (!current.enabled) {
          await trx.raw(`ALTER TABLE ?? ENABLE ROW LEVEL SECURITY`, [table]);
          touched = true;
        }
        if (force && !current.forced) {
          await trx.raw(`ALTER TABLE ?? FORCE ROW LEVEL SECURITY`, [table]);
          touched = true;
        } else if (!force && current.forced) {
          await trx.raw(`ALTER TABLE ?? NO FORCE ROW LEVEL SECURITY`, [table]);
          touched = true;
        }
      } else {
        if (current.forced) {
          await trx.raw(`ALTER TABLE ?? NO FORCE ROW LEVEL SECURITY`, [table]);
          touched = true;
        }
        if (current.enabled) {
          await trx.raw(`ALTER TABLE ?? DISABLE ROW LEVEL SECURITY`, [table]);
          touched = true;
        }
      }
      if (touched) changed.push(table);
    }

    const grantedTo = options.appRole ? await grantAppRole(trx, options.appRole) : null;
    return { enabled: options.enabled, forced: force, tables, changed, grantedTo };
  });
}

/**
 * Row privileges for the app role, short of rewriting the audit log. Grants only
 * what is missing, so a steady-state boot issues nothing.
 */
async function grantAppRole(trx: KnexType.Transaction, role: string): Promise<string | null> {
  const {
    rows: [me],
  } = await trx.raw(`SELECT current_user AS name, EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ?) AS present`, [
    role,
  ]);
  if (me.name === role) return null;
  if (!me.present) throw new Error(`DATABASE_APP_URL names role "${role}", which does not exist.`);

  const {
    rows: [schema],
  } = await trx.raw(`SELECT has_schema_privilege(?, current_schema(), 'USAGE') AS usable`, [role]);
  if (!schema.usable) await trx.raw(`GRANT USAGE ON SCHEMA ${await currentSchemaIdent(trx)} TO ??`, [role]);

  // has_*_privilege with a list answers whether ANY is held, so each is asked alone.

  const { rows: tables } = await trx.raw(
    `SELECT c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND c.relname <> 'audit_log'
        AND c.relispartition = false
        AND NOT (has_table_privilege(?, c.oid, 'SELECT') AND has_table_privilege(?, c.oid, 'INSERT')
             AND has_table_privilege(?, c.oid, 'UPDATE') AND has_table_privilege(?, c.oid, 'DELETE'))`,
    [role, role, role, role],
  );
  for (const { name } of tables as Array<{ name: string }>) {
    await trx.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ?? TO ??`, [name, role]);
  }

  const { rows: audit } = await trx.raw(
    `SELECT has_table_privilege(?, c.oid, 'SELECT') AS can_select,
            has_table_privilege(?, c.oid, 'INSERT') AS can_insert,
            has_table_privilege(?, c.oid, 'UPDATE, DELETE, TRUNCATE') AS can_rewrite
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relname = 'audit_log'`,
    [role, role, role],
  );
  if (audit[0]) {
    if (!audit[0].can_select || !audit[0].can_insert) await trx.raw(`GRANT SELECT, INSERT ON audit_log TO ??`, [role]);
    if (audit[0].can_rewrite) await trx.raw(`REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM ??`, [role]);
  }

  const { rows: sequences } = await trx.raw(
    `SELECT c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind = 'S'
        AND NOT (has_sequence_privilege(?, c.oid, 'USAGE') AND has_sequence_privilege(?, c.oid, 'SELECT')
             AND has_sequence_privilege(?, c.oid, 'UPDATE'))`,
    [role, role, role],
  );
  for (const { name } of sequences as Array<{ name: string }>) {
    await trx.raw(`GRANT USAGE, SELECT, UPDATE ON SEQUENCE ?? TO ??`, [name, role]);
  }

  const { rows: prune } = await trx.raw(
    `SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = current_schema() AND p.proname = 'audit_log_prune'
        AND NOT has_function_privilege(?, p.oid, 'EXECUTE')`,
    [role],
  );
  for (const { oid } of prune as Array<{ oid: number }>) {
    const {
      rows: [sig],
    } = await trx.raw(`SELECT ?::regprocedure::text AS signature`, [oid]);
    await trx.raw(`GRANT EXECUTE ON FUNCTION ${sig.signature} TO ??`, [role]);
  }
  return role;
}

async function currentSchemaIdent(trx: KnexType.Transaction): Promise<string> {
  const {
    rows: [row],
  } = await trx.raw(`SELECT quote_ident(current_schema()) AS ident`);
  return row.ident;
}

export interface AppRoleCheck {
  role: string;
  bypassesRls: boolean;
  canRewriteAudit: boolean;
  /**
   * Owners of this schema's tables that the app's role is a member of without
   * being one. Postgres treats a role that inherits the owner's rights as the
   * owner, so without FORCE no policy applies to it; and any member may `SET
   * ROLE` to the owner and rewrite the audit log.
   */
  ownerRolesHeld: string[];
  /** Tables with row-level security enabled that still do not bind this connection. */
  unboundTables: string[];
}

/** What the app's own connection may do, asked of that connection. */
export async function inspectAppRole(app: KnexType): Promise<AppRoleCheck> {
  const {
    rows: [row],
  } = await app.raw(
    `SELECT current_user AS role,
            (r.rolsuper OR r.rolbypassrls) AS bypasses_rls,
            COALESCE(has_table_privilege(to_regclass('audit_log'), 'UPDATE, DELETE, TRUNCATE'), false) AS can_rewrite_audit,
            ARRAY(SELECT DISTINCT o.rolname::text
                    FROM pg_class c
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    JOIN pg_roles o ON o.oid = c.relowner
                   WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
                     AND c.relowner <> r.oid AND pg_has_role(current_user, c.relowner, 'MEMBER')
                   ORDER BY 1) AS owner_roles_held,
            ARRAY(SELECT c.relname::text
                    FROM pg_class c
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                   WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND c.relrowsecurity
                     AND NOT row_security_active(c.oid)
                   ORDER BY 1) AS unbound_tables
       FROM pg_roles r WHERE r.rolname = current_user`,
  );
  return {
    role: row.role,
    bypassesRls: Boolean(row.bypasses_rls),
    canRewriteAudit: Boolean(row.can_rewrite_audit),
    ownerRolesHeld: (row.owner_roles_held ?? []) as string[],
    unboundTables: (row.unbound_tables ?? []) as string[],
  };
}

/**
 * The boot step (scripts/main.ts): reconcile as the owner, then check the app's
 * own connection. Returns false when the instance must not start: the flag is
 * on and the policies would not bind the app's connection, so the protection
 * the operator asked for would silently not exist. That is a superuser or
 * BYPASSRLS role, an app role of its own that is a member of the tables' owner,
 * or any other table where `row_security_active` is false for the app.
 *
 * Not Postgres: reports that the flag does nothing and returns true.
 */
export async function applyDatabaseRoles(
  owner: KnexType,
  appConfig: KnexType.Config,
  env: NodeJS.ProcessEnv = process.env,
  log: Pick<Console, "log" | "warn" | "error"> = console,
): Promise<boolean> {
  const enabled = rowLevelSecurityRequested(env);
  if (!hasRowLevelSecurity(owner)) {
    if (enabled) {
      log.warn(
        "KENER_POSTGRES_RLS is set, but row-level security is Postgres-only. " +
          "This database relies on application-level org scoping alone.",
      );
    }
    return true;
  }

  const appRole = roleFromUrl(env.DATABASE_APP_URL?.trim());
  let separateRole: boolean;
  try {
    const result = await reconcileRowLevelSecurity(owner, { enabled, appRole });
    if (result.changed.length > 0) {
      log.log(`Row-level security ${enabled ? "enabled" : "disabled"} on ${result.changed.length} table(s).`);
    }
    separateRole = result.grantedTo !== null;
  } catch (error) {
    log.error("Could not apply database roles and row-level security:", error);
    return !enabled;
  }

  if (!enabled && !appRole) return true;

  const app = Knex({ ...appConfig, pool: { min: 0, max: 1 } });
  try {
    const check = await inspectAppRole(app);
    if (enabled && check.bypassesRls) {
      log.error(
        `KENER_POSTGRES_RLS is on, but the app connects as "${check.role}", a superuser or BYPASSRLS role, ` +
          "which Postgres exempts from every policy. Connect the app as an ordinary role (DATABASE_APP_URL).",
      );
      return false;
    }
    const owners = check.ownerRolesHeld.map((name) => `"${name}"`).join(", ");
    if (separateRole && owners) {
      const held =
        `the app role "${check.role}" is a member of ${owners}, which owns the tables, so it holds the owner's ` +
        "rights: no policy binds it and it can rewrite audit_log. Revoke that membership.";
      if (enabled) {
        log.error(`KENER_POSTGRES_RLS is on, but ${held}`);
        return false;
      }
      log.warn(`With DATABASE_APP_URL, ${held}`);
    }
    if (enabled && check.unboundTables.length > 0) {
      log.error(
        `KENER_POSTGRES_RLS is on, but row-level security does not apply to "${check.role}" on ` +
          `${check.unboundTables.join(", ")}.`,
      );
      return false;
    }
    if (env.DATABASE_APP_URL?.trim() && check.canRewriteAudit) {
      log.warn(`The app role "${check.role}" can still update or delete audit_log rows.`);
    }
    return true;
  } finally {
    await app.destroy();
  }
}

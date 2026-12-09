import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Knex, { type Knex as KnexType } from "knex";
import { BaseRepository } from "./repositories/base";
import { AuditRepository } from "./repositories/audit";
import { StandbyRepository } from "./repositories/standby";
import { OrgsRepository } from "./repositories/orgs";
import { RollupsRepository } from "./repositories/rollups";
import { runAcrossOrgs, runWithOrg } from "./orgContext";
import { runInTrx } from "./trxContext";
import {
  ALL_ORGS,
  appKnexConfig,
  applyDatabaseRoles,
  reconcileRowLevelSecurity,
  startConnectionsAt,
} from "./rowLevelSecurity";

// KENER-33, end to end against a real Postgres: the item's acceptance test.
// With RLS on, the application's own org filter is deliberately broken, and the
// database must still refuse to return or accept another org's rows.
//
// Needs `KENER_TEST_POSTGRES_URL`, a superuser URL to a server where it may
// create and drop a scratch database and two roles. Skipped without one; CI sets
// it (test.yml).

// The application filter, switchable off. `table()` asks `isTenantTable`; with
// it answering false, every repository query is unscoped, as a bug would be.
const filter = vi.hoisted(() => ({ broken: false }));
vi.mock("./tenantTables", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tenantTables")>();
  return { ...actual, isTenantTable: (table: string) => !filter.broken && actual.isTenantTable(table) };
});

// The `db` singleton the retention sweep reads through, pointed at this
// scratch database per test.
const dbImpl = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("./db", () => ({
  default: new Proxy({}, { get: (_target, key: string) => dbImpl.current[key] }),
}));
const { runRetention } = await import("../services/retention");

const ADMIN_URL = process.env.KENER_TEST_POSTGRES_URL;
const migrations = import.meta.glob<KnexType.Migration>("/migrations/*.ts", { eager: true });

const suffix = `${process.pid}_${Date.now().toString(36)}`;
const DB = `kener_rls_${suffix}`;
const OWNER = `kener_rls_owner_${suffix}`;
const APP = `kener_rls_app_${suffix}`;
const MEMBER = `kener_rls_member_${suffix}`;
const PASSWORD = "scratch-only";

function urlFor(user: string): string {
  const url = new URL(ADMIN_URL!);
  url.username = user;
  url.password = PASSWORD;
  url.pathname = `/${DB}`;
  return url.toString();
}

const pgConfig = (url: string, afterCreate?: unknown): KnexType.Config =>
  ({
    client: "pg",
    connection: { connectionString: url },
    pool: { min: 0, max: 2, ...(afterCreate ? { afterCreate } : {}) },
  }) as KnexType.Config;

/** Exposes the chokepoint, as base.test.ts does. */
class Probe extends BaseRepository {
  scoped(table: string) {
    return this.table(table);
  }
  unscoped() {
    return this.knexUnscoped;
  }
}

describe.skipIf(!ADMIN_URL)("row-level security on Postgres", () => {
  let admin: KnexType;
  let owner: KnexType;
  let app: KnexType;
  let probe: Probe;
  const env = () => ({ KENER_POSTGRES_RLS: "true", DATABASE_APP_URL: urlFor(APP) });
  const quiet = { log: () => {}, warn: () => {}, error: () => {} };

  const tags = async (rows: Array<{ tag: string }>) => rows.map((r) => r.tag).sort();

  beforeAll(async () => {
    admin = Knex(pgConfig(ADMIN_URL!));
    // Ordinary roles: no superuser, no BYPASSRLS. The owner owns the database.
    await admin.raw(`CREATE ROLE ?? LOGIN PASSWORD '${PASSWORD}'`, [OWNER]);
    await admin.raw(`CREATE ROLE ?? LOGIN PASSWORD '${PASSWORD}'`, [APP]);
    // An app role that is also a member of the owner, as `GRANT kener TO kener_app` makes it.
    await admin.raw(`CREATE ROLE ?? LOGIN PASSWORD '${PASSWORD}' IN ROLE ??`, [MEMBER, OWNER]);
    await admin.raw(`CREATE DATABASE ?? OWNER ??`, [DB, OWNER]);

    owner = Knex(pgConfig(urlFor(OWNER), startConnectionsAt(ALL_ORGS)));
    // As an ordinary owner. Before KENER-33 this failed at phase 3, because an
    // earlier migration had revoked the owner's own UPDATE on audit_log.
    await owner.migrate.latest({
      migrationSource: {
        getMigrations: async () => Object.keys(migrations).sort(),
        getMigrationName: (name: string) => name.slice("/migrations/".length),
        getMigration: async (name: string) => migrations[name],
      },
    });

    await owner("orgs").insert({ id: 2, slug: "second", name: "Second", status: "ACTIVE", tag_prefix: "second-" });
    await owner("monitors").insert([
      { tag: "one-a", name: "One A", org_id: 1 },
      { tag: "one-b", name: "One B", org_id: 1 },
      { tag: "two-a", name: "Two A", org_id: 2 },
    ]);
    const audit = (org_id: number, ts: number) => ({
      org_id,
      ts,
      actor_type: "system",
      action: "x",
      outcome: "success",
    });
    await owner("audit_log").insert([audit(1, 100), audit(1, 5000), audit(2, 100), audit(2, 5000)]);

    expect(await applyDatabaseRoles(owner, pgConfig(urlFor(APP)), env(), quiet)).toBe(true);

    // One connection, so the statement after a rollback reuses the rolled-back one.
    const appConfig = appKnexConfig(pgConfig(urlFor(APP)), env());
    app = Knex({ ...appConfig, pool: { ...(appConfig.pool as object), max: 1 } });
    probe = new Probe(app);
  }, 120_000);

  afterAll(async () => {
    filter.broken = false;
    await app?.destroy();
    await owner?.destroy();
    if (admin) {
      await admin.raw(`DROP DATABASE IF EXISTS ?? WITH (FORCE)`, [DB]);
      await admin.raw(`DROP ROLE IF EXISTS ??`, [APP]);
      await admin.raw(`DROP ROLE IF EXISTS ??`, [MEMBER]);
      await admin.raw(`DROP ROLE IF EXISTS ??`, [OWNER]);
      await admin.destroy();
    }
  });

  it("returns only the org's rows when the application filter is broken", async () => {
    filter.broken = true;
    try {
      const one = await runWithOrg(1, async () => tags(await probe.scoped("monitors").select("tag")));
      const two = await runWithOrg(2, async () => tags(await probe.scoped("monitors").select("tag")));
      expect(one).toEqual(["one-a", "one-b"]);
      expect(two).toEqual(["two-a"]);
    } finally {
      filter.broken = false;
    }
  });

  it("scopes raw SQL the application never filtered", async () => {
    const raw = async () => (await probe.unscoped().raw("select tag from monitors")).rows as Array<{ tag: string }>;
    expect(await runWithOrg(2, async () => tags(await raw()))).toEqual(["two-a"]);
    expect(await runAcrossOrgs(async () => tags(await raw()))).toEqual(["one-a", "one-b", "two-a"]);
  });

  it("returns nothing at all outside any org", async () => {
    const { rows } = await probe.unscoped().raw("select tag from monitors");
    expect(rows).toEqual([]);
  });

  // pg_dump turns row_security off, and then fails on any table a policy applies to.
  const asDump = (knex: KnexType, setup?: string) =>
    knex.transaction(async (trx) => {
      await trx.raw(setup ?? "SET LOCAL row_security = off");
      return (await trx.raw("select tag from monitors")).rows as Array<{ tag: string }>;
    });

  it("leaves the owner exempt when the app has a role of its own, so pg_dump as the owner works", async () => {
    const dumper = Knex(pgConfig(urlFor(OWNER)));
    try {
      expect(await tags(await asDump(dumper))).toEqual(["one-a", "one-b", "two-a"]);
    } finally {
      await dumper.destroy();
    }
  });

  it("binds the owner too when the app connects as the owner (FORCE)", async () => {
    const ownerEnv = { KENER_POSTGRES_RLS: "true" };
    expect(await applyDatabaseRoles(owner, pgConfig(urlFor(OWNER)), ownerEnv, quiet)).toBe(true);
    const asOwner = Knex(appKnexConfig(pgConfig(urlFor(OWNER)), ownerEnv));
    const dumper = Knex(pgConfig(urlFor(OWNER)));
    try {
      const { rows } = await runWithOrg(2, () => asOwner.raw("select tag from monitors"));
      expect(await tags(rows)).toEqual(["two-a"]);
      // What the docs say about backups then: a plain pg_dump stops, and the
      // PGOPTIONS form (every org, row security on) reads every row.
      await expect(asDump(dumper)).rejects.toThrow(/row-level security/);
      const all = await asDump(dumper, `select set_config('app.current_org', '${ALL_ORGS}', true)`);
      expect(await tags(all)).toEqual(["one-a", "one-b", "two-a"]);
    } finally {
      await asOwner.destroy();
      await dumper.destroy();
      expect(await applyDatabaseRoles(owner, pgConfig(urlFor(APP)), env(), quiet)).toBe(true);
    }
  });

  it("refuses to write a row into another org", async () => {
    await expect(
      runWithOrg(1, () => probe.unscoped()("monitors").insert({ tag: "planted", name: "Planted", org_id: 2 })),
    ).rejects.toThrow(/row-level security/);
    await expect(
      runWithOrg(1, () => probe.unscoped()("monitors").where({ tag: "one-a" }).update({ org_id: 2 })),
    ).rejects.toThrow(/row-level security/);
    // Nor reach another org's row to change it.
    const changed = await runWithOrg(1, () =>
      probe.unscoped()("monitors").where({ tag: "two-a" }).update({ name: "x" }),
    );
    expect(changed).toBe(0);
  });

  it("follows the org per statement inside one transaction, and after a rollback", async () => {
    // Outside the transaction first, so the connection holds org 1 when it begins.
    await runWithOrg(1, () => probe.unscoped()("monitors").select("tag"));
    const trx = await app.transaction();
    try {
      const inside = await runInTrx(trx, async () => ({
        one: await runWithOrg(1, async () => tags(await probe.unscoped()("monitors").select("tag"))),
        two: await runWithOrg(2, async () => tags(await probe.unscoped()("monitors").select("tag"))),
      }));
      expect(inside).toEqual({ one: ["one-a", "one-b"], two: ["two-a"] });
    } finally {
      // Inside the org, as db.withTransaction rolls back: the connection is
      // already at org 2, so nothing is set on the way out.
      await runWithOrg(2, () => trx.rollback());
    }
    // The rollback put the connection back to what it held before the
    // transaction, not org 2. Asking for org 2 again must set it again rather
    // than trust what was set inside.
    expect(await runWithOrg(2, async () => tags(await probe.unscoped()("monitors").select("tag")))).toEqual(["two-a"]);
  });

  it("gives the app role no way to rewrite the audit log", async () => {
    await runAcrossOrgs(async () => {
      await expect(probe.unscoped()("audit_log").update({ action: "rewritten" })).rejects.toThrow(/permission denied/);
      await expect(probe.unscoped()("audit_log").del()).rejects.toThrow(/permission denied/);
      await expect(probe.unscoped().raw("truncate audit_log")).rejects.toThrow(/permission denied/);
    });
  });

  it("prunes every org's old audit rows, from whichever org it is called", async () => {
    const audit = new AuditRepository(app);
    await runWithOrg(1, () =>
      audit.insertMany([{ org_id: 2, ts: 50, actor_type: "system", action: "y", outcome: "success" }]),
    );
    // Retention is the instance's: a suspended org's rows age out too.
    expect(await runWithOrg(1, () => audit.prune(1000))).toBe(3);
    const left = await owner("audit_log").select("org_id", "ts").orderBy(["org_id", "ts"]);
    expect(left).toEqual([
      { org_id: 1, ts: 5000 },
      { org_id: 2, ts: 5000 },
    ]);

    // Hardened: a pinned search_path, and no EXECUTE for PUBLIC.
    const { rows } = await owner.raw(
      `select p.proconfig, p.proacl::text as acl from pg_proc p where p.proname = 'audit_log_prune'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].proconfig.join(",")).toMatch(/^search_path=/);
    expect(rows[0].acl).not.toMatch(/[{,]=X/);
  });

  it("mirrors every org to a standby, whichever org the export request arrived in", async () => {
    const standby = new StandbyRepository(app);
    const request = { since: 0, after: null, imagesFingerprint: null, nowSeconds: 1_800_000_000 };
    // The primary's export endpoint runs inside the request's org.
    const page = await runWithOrg(1, () => standby.exportStandbyPage(request));
    expect(await tags(page.snapshot!.monitors as Array<{ tag: string }>)).toEqual(["one-a", "one-b", "two-a"]);

    // The standby's pull runs from a timer, outside any org. Applied onto the
    // same rows it changes nothing, and must not fail.
    await standby.applyStandbyPage(page, {
      first: true,
      final: true,
      dataAt: page.generatedAt,
      schema: page.schema,
      imagesFingerprint: page.imagesFingerprint,
      nowSeconds: page.generatedAt,
    });
    expect(await tags(await owner("monitors").select("tag"))).toEqual(["one-a", "one-b", "two-a"]);
  });

  it("confines the webhook child tables through their endpoint's org", async () => {
    const endpoint = (org_id: number) => ({
      org_id,
      name: `endpoint ${org_id}`,
      url: "https://example.test/hook",
      secret_encrypted: "scratch",
      created_at: 1,
      updated_at: 1,
    });
    const [one] = await owner("webhook_endpoints").insert(endpoint(1)).returning("id");
    const [two] = await owner("webhook_endpoints").insert(endpoint(2)).returning("id");
    await owner("webhook_endpoint_events").insert([
      { endpoint_id: one.id, event_type: "incident.*" },
      { endpoint_id: two.id, event_type: "incident.*" },
    ]);

    const seen = await runWithOrg(1, () => probe.unscoped()("webhook_endpoint_events").select("endpoint_id"));
    expect(seen).toEqual([{ endpoint_id: one.id }]);
    await expect(
      runWithOrg(1, () =>
        probe
          .unscoped()("webhook_endpoint_scopes")
          .insert({ endpoint_id: two.id, scope_type: "MONITOR", scope_value: "x" }),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("holds raw samples back per org, each as far as its own rollups reach", async () => {
    // Under `runAcrossOrgs` a guard read once sees one arbitrary org's
    // rollup_state row while the delete reaches every org's samples (KENER-33).
    const DAY = 86400;
    const NOW = 1_800_000_000;
    const cutoff = NOW - 30 * DAY;
    const rollups = new RollupsRepository(app);
    const orgs = new OrgsRepository(app);
    dbImpl.current = {
      getAllOrgs: () => orgs.getAllOrgs(),
      getRollupRegionIds: () => rollups.getRollupRegionIds(),
      getRollupState: (grain: "5m", regionId: number) => rollups.getRollupState(grain, regionId),
      knexForPartitionMaintenance: () => owner,
    };

    await owner("orgs").insert([
      { id: 3, slug: "third", name: "Third", status: "SUSPENDED", tag_prefix: "third-" },
      { id: 4, slug: "fourth", name: "Fourth", status: "SUSPENDED", tag_prefix: "fourth-" },
    ]);
    const state = (org_id: number, watermark_ts: number, backfill_complete = true) =>
      (["5m", "15m", "1h", "1d"] as const).map((grain) => ({
        org_id,
        grain,
        region_id: 0,
        watermark_ts,
        backfill_complete: grain === "1h" ? backfill_complete : true,
      }));
    await owner("rollup_state").insert([
      // Current. First in the heap, as the review's scenario has it.
      ...state(1, NOW - DAY),
      // The 5m grain five days behind the cutoff.
      ...state(2, NOW - DAY).map((row) => (row.grain === "5m" ? { ...row, watermark_ts: cutoff - 5 * DAY } : row)),
      // Its hourly backfill never finished.
      ...state(3, NOW - DAY, false),
      // Suspended twenty days before the cutoff: its rollups stopped there, and so did its samples.
      ...state(4, cutoff - 20 * DAY),
    ]);
    const sample = (org_id: number, monitor_tag: string, timestamp: number) => ({
      org_id,
      monitor_tag,
      region_id: 0,
      timestamp,
      status: "UP",
      latency: 1,
      type: "REALTIME",
    });
    await owner("monitoring_data").insert([
      sample(1, "one-a", cutoff - 10 * DAY),
      sample(1, "one-a", cutoff - DAY),
      sample(1, "one-a", cutoff + DAY),
      sample(2, "two-a", cutoff - 10 * DAY),
      sample(2, "two-a", cutoff - 2 * DAY),
      sample(2, "two-a", cutoff + DAY),
      sample(3, "three-a", cutoff - 10 * DAY),
      sample(3, "three-a", cutoff + DAY),
      sample(4, "four-a", cutoff - 25 * DAY),
    ]);
    const left = async () =>
      (await owner("monitoring_data").select("org_id", "timestamp").orderBy(["org_id", "timestamp"])).map(
        (row: { org_id: number; timestamp: number }) => `${row.org_id}@${(row.timestamp - cutoff) / DAY}`,
      );
    const policy = { enabled: true, retentionDays: 30, rollup1dRetentionDays: 0 };

    try {
      const plan = await runWithOrg(1, () => runRetention(policy, NOW, true));
      const raw = plan.stages[0];
      expect(raw.rowsToDelete).toBe(4);
      expect(raw.held).toEqual([
        {
          orgId: 2,
          deletedBefore: cutoff - 5 * DAY,
          reason: "the 5m rollup watermark is 5 day(s) behind the retention cutoff",
        },
        { orgId: 3, deletedBefore: null, reason: "the 1h rollup backfill has not finished" },
      ]);

      const run = await runRetention(policy, NOW, false);
      expect(run.stages[0].rowsDeleted).toBe(4);
      expect(await left()).toEqual(["1@1", "2@-2", "2@1", "3@-10", "3@1"]);
    } finally {
      await owner("monitoring_data").del();
      await owner("rollup_state").del();
      await owner("orgs").whereIn("id", [3, 4]).del();
      dbImpl.current = {};
    }
  });

  it("changes nothing on a second boot", async () => {
    const again = await reconcileRowLevelSecurity(owner, { enabled: true, appRole: APP });
    expect(again.changed).toEqual([]);
    expect(again.forced).toBe(false);
    expect(again.tables).toContain("webhook_endpoint_events");
    expect(again.tables).toContain("webhook_endpoint_scopes");
    expect(again.tables).toContain("monitors");
    expect(again.tables).toContain("audit_log");
    expect(again.tables).toContain("monitoring_data");
  });

  it("refuses to start when the app's role bypasses every policy", async () => {
    expect(await applyDatabaseRoles(owner, pgConfig(ADMIN_URL!), { KENER_POSTGRES_RLS: "true" }, quiet)).toBe(false);
  });

  it("refuses to start when the app role is a member of the owner, whose rights bypass every policy", async () => {
    const memberEnv = { KENER_POSTGRES_RLS: "true", DATABASE_APP_URL: urlFor(MEMBER) };
    const errors: unknown[] = [];
    const log = { ...quiet, error: (...args: unknown[]) => errors.push(args.join(" ")) };
    const member = Knex(appKnexConfig(pgConfig(urlFor(MEMBER)), memberEnv));
    try {
      expect(await applyDatabaseRoles(owner, pgConfig(urlFor(MEMBER)), memberEnv, log)).toBe(false);
      expect(String(errors[0])).toMatch(/is a member of/);
      // Why: in org 1 it still reads org 2's row.
      const { rows } = await runWithOrg(1, () => member.raw("select tag from monitors"));
      expect(await tags(rows)).toEqual(["one-a", "one-b", "two-a"]);
    } finally {
      await member.destroy();
      expect(await applyDatabaseRoles(owner, pgConfig(urlFor(APP)), env(), quiet)).toBe(true);
    }
  });

  it("refuses to start when a policy does not bind the app on some table", async () => {
    // The app role owning a tenant table itself, where nothing sets FORCE: exempt there.
    const superUrl = new URL(ADMIN_URL!);
    superUrl.pathname = `/${DB}`;
    const su = Knex(pgConfig(superUrl.toString()));
    const errors: unknown[] = [];
    const log = { ...quiet, error: (...args: unknown[]) => errors.push(args.join(" ")) };
    try {
      await su.raw(`ALTER TABLE monitors OWNER TO ??`, [APP]);
      expect(await applyDatabaseRoles(owner, pgConfig(urlFor(APP)), env(), log)).toBe(false);
      expect(String(errors[0])).toMatch(/does not apply to .* on monitors/);
    } finally {
      await su.raw(`ALTER TABLE monitors OWNER TO ??`, [OWNER]);
      await su.destroy();
    }
    expect(await applyDatabaseRoles(owner, pgConfig(urlFor(APP)), env(), quiet)).toBe(true);
  });

  it("turns off again with the flag", async () => {
    expect(await applyDatabaseRoles(owner, pgConfig(urlFor(APP)), { DATABASE_APP_URL: urlFor(APP) }, quiet)).toBe(true);
    const { rows } = await probe.unscoped().raw("select tag from monitors");
    expect(await tags(rows)).toEqual(["one-a", "one-b", "two-a"]);

    const audit = new AuditRepository(app);
    await runAcrossOrgs(() =>
      audit.insertMany([{ org_id: 2, ts: 60, actor_type: "system", action: "z", outcome: "success" }]),
    );
    expect(await runWithOrg(1, () => audit.prune(1000))).toBe(1);

    // The audit log stays append-only for the app role: that does not depend on the flag.
    await expect(runAcrossOrgs(() => probe.unscoped()("audit_log").del())).rejects.toThrow(/permission denied/);
  });
});

describe.skipIf(!ADMIN_URL)("an install stuck at phase 3 by the old audit revoke", () => {
  const STUCK_DB = `kener_rls_stuck_${suffix}`;
  const STUCK_OWNER = `kener_rls_stuck_owner_${suffix}`;
  let admin: KnexType;
  let owner: KnexType;

  const APPEND_ONLY = "/migrations/20260908150000_audit_log_append_only_pg.ts";
  const OWNER_RIGHTS = "/migrations/20260908150500_audit_log_owner_rights_pg.ts";
  const PHASE_3 = "/migrations/20260909120000_add_org_schema_phase3.ts";

  // 20260908150000 as released before KENER-33: it revoked the owner's own rights.
  const oldAppendOnly: KnexType.Migration = {
    up: async (knex) => {
      await migrations[APPEND_ONLY].up(knex);
      const { rows } = await knex.raw("SELECT current_user AS role");
      await knex.raw(`REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM ??`, [rows[0].role]);
    },
    down: async () => {},
  };

  const source = (names: string[], replace: Record<string, KnexType.Migration> = {}) => ({
    getMigrations: async () => names,
    getMigrationName: (name: string) => name.slice("/migrations/".length),
    getMigration: async (name: string) => replace[name] ?? migrations[name],
  });
  const all = Object.keys(migrations).sort();
  const released = all.filter((name) => name !== OWNER_RIGHTS);

  beforeAll(async () => {
    admin = Knex(pgConfig(ADMIN_URL!));
    await admin.raw(`CREATE ROLE ?? LOGIN PASSWORD '${PASSWORD}'`, [STUCK_OWNER]);
    await admin.raw(`CREATE DATABASE ?? OWNER ??`, [STUCK_DB, STUCK_OWNER]);
    const url = new URL(urlFor(STUCK_OWNER));
    url.pathname = `/${STUCK_DB}`;
    owner = Knex(pgConfig(url.toString(), startConnectionsAt(ALL_ORGS)));
  }, 60_000);

  afterAll(async () => {
    await owner?.destroy();
    if (admin) {
      await admin.raw(`DROP DATABASE IF EXISTS ?? WITH (FORCE)`, [STUCK_DB]);
      await admin.raw(`DROP ROLE IF EXISTS ??`, [STUCK_OWNER]);
      await admin.destroy();
    }
  });

  it("migrates on the next boot", async () => {
    const before = released.filter((name) => name < PHASE_3);
    await owner.migrate.latest({ migrationSource: source(before, { [APPEND_ONLY]: oldAppendOnly }) });
    // Stuck: phase 3 backfills audit_log.org_id, which the owner may no longer update.
    await expect(
      owner.migrate.latest({ migrationSource: source(released, { [APPEND_ONLY]: oldAppendOnly }) }),
    ).rejects.toThrow(/permission denied/);

    // The next release: its pending migrations include the earlier-named grant.
    await owner.migrate.latest({ migrationSource: source(all) });
    const { rows } = await owner.raw(`SELECT has_table_privilege('audit_log', 'UPDATE') AS can_update`);
    expect(rows[0].can_update).toBe(true);
  }, 120_000);
});

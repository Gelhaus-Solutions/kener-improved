import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Knex, { type Knex as KnexType } from "knex";
import { AuditRepository } from "./repositories/audit";
import { runWithOrg } from "./orgContext";
import { ALL_ORGS, appKnexConfig, applyDatabaseRoles, startConnectionsAt } from "./rowLevelSecurity";

// KENER-33 against a real Postgres: the app role, with row-level security on,
// cannot empty the audit log through `audit_log_prune`, the SECURITY DEFINER
// function that holds the DELETE it was denied. Rows younger than 30 days stay,
// whatever cutoff the caller names.
//
// Needs `KENER_TEST_POSTGRES_URL`, a superuser URL to a server where it may
// create and drop a scratch database and two roles. Skipped without one; CI sets
// it (test.yml).

const ADMIN_URL = process.env.KENER_TEST_POSTGRES_URL;
const migrations = import.meta.glob<KnexType.Migration>("/migrations/*.ts", { eager: true });

const suffix = `${process.pid}_${Date.now().toString(36)}`;
const DB = `kener_prune_${suffix}`;
const OWNER = `kener_prune_owner_${suffix}`;
const APP = `kener_prune_app_${suffix}`;
const PASSWORD = "scratch-only";
const DAY = 86400;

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

describe.skipIf(!ADMIN_URL)("audit_log_prune on Postgres", () => {
  let admin: KnexType;
  let owner: KnexType;
  let app: KnexType;
  const env = () => ({ KENER_POSTGRES_RLS: "true", DATABASE_APP_URL: urlFor(APP) });
  const quiet = { log: () => {}, warn: () => {}, error: () => {} };

  /** The database's clock, which the function's floor is measured by. */
  const dbNow = async () =>
    Number((await owner.raw("select floor(extract(epoch from now()))::integer as t")).rows[0].t);

  const seed = async (ages: number[]) => {
    const now = await dbNow();
    await owner("audit_log").del();
    await owner("audit_log").insert(
      ages.flatMap((age) =>
        [1, 2].map((org_id) => ({
          org_id,
          ts: now - age,
          actor_type: "system",
          action: `aged-${age}`,
          outcome: "success",
        })),
      ),
    );
  };

  const left = async () =>
    (await owner("audit_log").select("org_id", "action").orderBy(["org_id", "id"])).map(
      (r: { org_id: number; action: string }) => `${r.org_id}:${r.action}`,
    );

  beforeAll(async () => {
    admin = Knex(pgConfig(ADMIN_URL!));
    await admin.raw(`CREATE ROLE ?? LOGIN PASSWORD '${PASSWORD}'`, [OWNER]);
    await admin.raw(`CREATE ROLE ?? LOGIN PASSWORD '${PASSWORD}'`, [APP]);
    await admin.raw(`CREATE DATABASE ?? OWNER ??`, [DB, OWNER]);

    owner = Knex(pgConfig(urlFor(OWNER), startConnectionsAt(ALL_ORGS)));
    await owner.migrate.latest({
      migrationSource: {
        getMigrations: async () => Object.keys(migrations).sort(),
        getMigrationName: (name: string) => name.slice("/migrations/".length),
        getMigration: async (name: string) => migrations[name],
      },
    });
    await owner("orgs").insert({ id: 2, slug: "second", name: "Second", status: "ACTIVE", tag_prefix: "second-" });

    expect(await applyDatabaseRoles(owner, pgConfig(urlFor(APP)), env(), quiet)).toBe(true);
    app = Knex(appKnexConfig(pgConfig(urlFor(APP)), env()));
  }, 120_000);

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
    if (admin) {
      await admin.raw(`DROP DATABASE IF EXISTS ?? WITH (FORCE)`, [DB]);
      await admin.raw(`DROP ROLE IF EXISTS ??`, [APP]);
      await admin.raw(`DROP ROLE IF EXISTS ??`, [OWNER]);
      await admin.destroy();
    }
  });

  it("keeps every row younger than 30 days when the app role asks for all of them", async () => {
    await seed([400 * DAY, 31 * DAY, 29 * DAY, DAY, 0]);
    const { rows } = await app.raw("select audit_log_prune(2147483647) as removed");
    expect(Number(rows[0].removed)).toBe(4);
    expect(await left()).toEqual([
      "1:aged-2505600",
      "1:aged-86400",
      "1:aged-0",
      "2:aged-2505600",
      "2:aged-86400",
      "2:aged-0",
    ]);
  });

  it("deletes nothing for a NULL cutoff", async () => {
    await seed([400 * DAY]);
    const { rows } = await app.raw("select audit_log_prune(NULL) as removed");
    expect(Number(rows[0].removed)).toBe(0);
    expect(await left()).toHaveLength(2);
  });

  it("still prunes to an earlier cutoff, every org's rows, through the repository", async () => {
    await seed([400 * DAY, 100 * DAY, 29 * DAY]);
    const now = await dbNow();
    const audit = new AuditRepository(app);
    expect(await runWithOrg(1, () => audit.prune(now - 365 * DAY))).toBe(2);
    expect(await left()).toEqual(["1:aged-8640000", "1:aged-2505600", "2:aged-8640000", "2:aged-2505600"]);
    // A cutoff past the floor removes only what is older than the floor.
    expect(await runWithOrg(1, () => audit.prune(now + DAY))).toBe(2);
    expect(await left()).toEqual(["1:aged-2505600", "2:aged-2505600"]);
  });

  it("leaves the app role no other way to delete", async () => {
    await seed([400 * DAY]);
    await expect(app.raw("delete from audit_log")).rejects.toThrow(/permission denied/);
    await expect(app.raw("truncate audit_log")).rejects.toThrow(/permission denied/);
    // Grants, SECURITY DEFINER and the pinned search_path survived the replace.
    const { rows } = await owner.raw(
      `select p.prosecdef, p.proconfig, p.proacl::text as acl from pg_proc p where p.proname = 'audit_log_prune'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].prosecdef).toBe(true);
    expect(rows[0].proconfig.join(",")).toMatch(/^search_path=/);
    expect(rows[0].acl).not.toMatch(/[{,]=X/);
    expect(rows[0].acl).toContain(`${APP}=X`);
  });
});

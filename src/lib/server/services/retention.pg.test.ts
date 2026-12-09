import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Knex, { type Knex as KnexType } from "knex";
import DbImpl from "../db/dbimpl";
import { runAcrossOrgs } from "../db/orgContext";
import { periodBounds } from "../db/partitions";

// KENER-33, on a partitioned `monitoring_data` in a real Postgres: a suspended
// org must not keep every partition after its suspension day for every org.
//
// Needs `KENER_TEST_POSTGRES_URL`, a superuser URL to a server where it may
// create and drop a scratch database. Skipped without one; CI sets it (test.yml).

// The `db` singleton the scheduler and the retention sweep use, pointed at the
// scratch database.
const dbImpl = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../db/db", () => ({
  default: new Proxy({}, { get: (_target, key: string) => dbImpl.current[key] }),
}));
const { runRetention } = await import("./retention");
const { default: rollupScheduler } = await import("../schedulers/rollupScheduler");

const ADMIN_URL = process.env.KENER_TEST_POSTGRES_URL;
const migrations = import.meta.glob<KnexType.Migration>("/migrations/*.ts", { eager: true });
const DB = `kener_retention_${process.pid}_${Date.now().toString(36)}`;

const DAY = 86400;
const at = (year: number, month: number, day: number, hour = 0, minute = 0) =>
  Date.UTC(year, month - 1, day, hour, minute) / 1000;
const monthPartition = (ts: number) => `monitoring_data_${periodBounds(ts, "month").suffix}`;

describe.skipIf(!ADMIN_URL)("retention on a partitioned monitoring_data", () => {
  let admin: KnexType;
  let knex: KnexType;
  let db: DbImpl;

  beforeAll(async () => {
    admin = Knex({ client: "pg", connection: { connectionString: ADMIN_URL } });
    await admin.raw(`CREATE DATABASE ??`, [DB]);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DB}`;
    const config = { client: "pg", connection: { connectionString: url.toString() }, pool: { min: 0, max: 2 } };

    knex = Knex(config);
    await knex.migrate.latest({
      migrationSource: {
        getMigrations: async () => Object.keys(migrations).sort(),
        getMigrationName: (name: string) => name.slice("/migrations/".length),
        getMigration: async (name: string) => migrations[name],
      },
    });

    // What `npm run pg:partition-monitoring-data` leaves: monthly partitions
    // and a default, keyed as before.
    await knex.raw(`ALTER TABLE monitoring_data RENAME TO monitoring_data_plain`);
    await knex.raw(
      `CREATE TABLE monitoring_data (LIKE monitoring_data_plain INCLUDING DEFAULTS) PARTITION BY RANGE ("timestamp")`,
    );
    await knex.raw(`ALTER TABLE monitoring_data ADD PRIMARY KEY (monitor_tag, region_id, "timestamp")`);
    await knex.raw(`CREATE TABLE monitoring_data_default PARTITION OF monitoring_data DEFAULT`);
    for (let month = periodBounds(at(2026, 10, 1), "month"); month.start < at(2027, 5, 1); ) {
      await knex.raw(
        `CREATE TABLE ?? PARTITION OF monitoring_data FOR VALUES FROM (${month.start}) TO (${month.end})`,
        [`monitoring_data_${month.suffix}`],
      );
      month = periodBounds(month.end, "month");
    }

    db = new DbImpl(config as KnexType.Config);
    dbImpl.current = db as unknown as Record<string, unknown>;
  }, 120_000);

  afterAll(async () => {
    vi.useRealTimers();
    dbImpl.current = {};
    await db?.close();
    await knex?.destroy();
    if (admin) {
      await admin.raw(`DROP DATABASE IF EXISTS ?? WITH (FORCE)`, [DB]);
      await admin.destroy();
    }
  });

  it("drops the partitions after a suspension day once the scheduler has rolled the suspended org up", async () => {
    const NOW = at(2027, 3, 15);
    const cutoff = NOW - 30 * DAY;
    const SUSPENDED = at(2026, 12, 10, 12);

    await knex("orgs").insert({ id: 2, slug: "second", name: "Second", status: "SUSPENDED", tag_prefix: "second-" });
    await knex("monitors").insert([
      { tag: "one-a", name: "One A", org_id: 1 },
      { tag: "two-a", name: "Two A", org_id: 2 },
    ]);
    // Each org's rollups as the scheduler left them: org 1 current, org 2
    // stopped where it was suspended, an hour short of its last samples.
    const state = (org_id: number, hourWatermark: number) =>
      (["5m", "15m", "1h", "1d"] as const).map((grain) => ({
        org_id,
        grain,
        region_id: 0,
        watermark_ts: grain === "1d" ? hourWatermark - (hourWatermark % DAY) : hourWatermark,
        backfill_complete: true,
      }));
    await knex("rollup_state").insert([...state(1, at(2027, 3, 14, 23)), ...state(2, SUSPENDED - 3600)]);
    const sample = (org_id: number, monitor_tag: string, timestamp: number) => ({
      org_id,
      monitor_tag,
      region_id: 0,
      timestamp,
      status: "UP",
      latency: 1,
      type: "REALTIME",
    });
    await knex("monitoring_data").insert([
      sample(1, "one-a", at(2026, 10, 15)),
      sample(1, "one-a", at(2026, 12, 15)),
      sample(1, "one-a", at(2027, 1, 15)),
      sample(1, "one-a", at(2027, 2, 1)),
      sample(1, "one-a", at(2027, 2, 20)),
      sample(1, "one-a", at(2027, 3, 14)),
      sample(2, "two-a", at(2026, 11, 15)),
      sample(2, "two-a", at(2026, 12, 10, 10, 30)),
      sample(2, "two-a", at(2026, 12, 10, 11, 30)),
    ]);
    const policy = { enabled: true, retentionDays: 30, rollup1dRetentionDays: 0 };

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW * 1000);

    // Before the pass: org 2's samples after its watermark keep every
    // partition from its suspension day, though the cutoff is two months on.
    const before = (await runRetention(policy, NOW, true)).stages[0];
    expect(before.held).toEqual([
      {
        orgId: 2,
        deletedBefore: at(2026, 12, 10),
        reason: "the 1d rollup watermark is 65 day(s) behind the retention cutoff",
      },
    ]);
    expect(before.partitionsToDrop).toEqual([monthPartition(at(2026, 10, 1)), monthPartition(at(2026, 11, 1))]);

    // The scheduler's five-minute pass, as its worker runs it.
    await runAcrossOrgs(() => rollupScheduler.runForwardPass());

    const sealed = await knex("rollup_state").where({ org_id: 2, grain: "1h", region_id: 0 }).first();
    expect(Number(sealed.watermark_ts)).toBe(at(2027, 3, 14, 23));
    // Its last samples are summarised before any of them may go.
    const buckets = await knex("monitor_rollup_5m")
      .where({ org_id: 2, monitor_tag: "two-a", region_id: 0 })
      .orderBy("bucket_start")
      .pluck("bucket_start");
    expect(buckets.map(Number)).toEqual([at(2026, 12, 10, 11, 30)]);

    const run = (await runRetention(policy, NOW, false)).stages[0];
    expect(run.held).toEqual([]);
    expect(run.partitionsToDrop).toEqual(
      [at(2026, 10, 1), at(2026, 11, 1), at(2026, 12, 1), at(2027, 1, 1)].map(monthPartition),
    );
    expect(run.rowsDeleted).toBe(1);
    const left = await knex("monitoring_data").orderBy(["org_id", "timestamp"]).select("org_id", "timestamp");
    expect(left.map((row: { org_id: number; timestamp: number }) => [row.org_id, Number(row.timestamp)])).toEqual([
      [1, at(2027, 2, 20)],
      [1, at(2027, 3, 14)],
    ]);
    expect(cutoff).toBe(at(2027, 2, 13));
  }, 120_000);
});

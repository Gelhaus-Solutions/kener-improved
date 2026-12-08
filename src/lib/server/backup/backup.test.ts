import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Knex from "knex";
import type { Knex as KnexType } from "knex";
import { ExportDatabase, PortableRow } from "./export.js";
import { ImportDatabase, ImportError } from "./import.js";
import { BACKUP_TABLES, MigrationName, SKIPPED_TABLES, TablesFor, type HistoryLevel } from "./tables.js";

/**
 * Export and import end to end on SQLite, against the real migrations: a
 * populated database written out and restored into an empty one.
 */

const migrations = import.meta.glob<KnexType.Migration>("/migrations/*.ts", { eager: true });
const ALL = Object.keys(migrations).sort();
const LATEST = MigrationName(ALL[ALL.length - 1]);

function migrationsUpTo(last?: string): KnexType.MigratorConfig {
  const names = last ? ALL.filter((n) => MigrationName(n) <= last) : ALL;
  return {
    migrationSource: {
      getMigrations: async () => names,
      getMigrationName: (name: string) => name.slice("/migrations/".length),
      getMigration: async (name: string) => migrations[name],
    },
  };
}

/** The import migrates from the same source as the test databases, not from the working directory. */
const OPTIONS = { migrations: migrationsUpTo() };

const memory = () => Knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });

type Row = Record<string, unknown>;

async function tableNames(knex: KnexType): Promise<string[]> {
  const rows = (await knex.raw("select name from sqlite_master where type = 'table'")) as Array<{ name: string }>;
  return rows.map((r) => r.name).sort();
}

async function populate(knex: KnexType): Promise<void> {
  await knex("site_data").where({ key: "title" }).update({ value: "Restored status" });
  await knex("users").insert({ id: 7, email: "ops@example.com", name: "Ops", password_hash: "x" });
  await knex("monitors").insert([
    { id: 3, org_id: 1, tag: "api", slug: "api", name: "API", monitor_type: "API" },
    { id: 4, org_id: 1, tag: "web", slug: "web", name: "Web", monitor_type: "API" },
  ]);
  await knex("pages").insert({ id: 2, org_id: 1, page_path: "status", page_title: "Status" });
  await knex("pages_monitors").insert({ org_id: 1, page_id: 2, monitor_tag: "api" });
  await knex("roles").insert({ id: "team_status", org_id: 1, role_name: "Team status" });
  // The older-schema case below populates a database from before the table.
  if (await knex.schema.hasTable("role_page_scope")) {
    await knex("role_page_scope").insert({ org_id: 1, roles_id: "team_status", page_id: 2 });
  }
  await knex("incidents").insert({ id: 5, org_id: 1, title: "API down", start_date_time: 600 });
  await knex("incident_monitors").insert({ org_id: 1, incident_id: 5, monitor_tag: "api" });
  await knex("incident_comments").insert({ org_id: 1, incident_id: 5, comment: "Looking", commented_at: 660 });
  await knex("maintenances").insert({
    id: 4,
    org_id: 1,
    title: "Upgrade",
    start_date_time: 7200,
    rrule: "FREQ=MINUTELY;COUNT=1",
    duration_seconds: 600,
  });
  await knex("maintenances_events").insert({
    org_id: 1,
    maintenance_id: 4,
    start_date_time: 7200,
    end_date_time: 7800,
  });
  await knex("monitoring_data").insert(
    [0, 60, 120].flatMap((timestamp) =>
      ["api", "web"].map((tag) => ({
        org_id: 1,
        monitor_tag: tag,
        region_id: 0,
        timestamp,
        status: "UP",
        latency: 12,
      })),
    ),
  );
  await knex("monitor_rollup_1d").insert({
    org_id: 1,
    monitor_tag: "api",
    region_id: 0,
    bucket_start: 0,
    computed_at: 1,
  });
  await knex("rollup_state").insert({ org_id: 1, grain: "1d", region_id: 0, watermark_ts: 86400 });
  await knex("audit_log").insert({ org_id: 1, ts: 600, actor_type: "user", action: "incident.create", outcome: "ok" });
  await knex("sessions").insert({ id: "s1", user_id: 7, issued_at: 1, last_seen_at: 1, expires_at: 9 });
}

async function exportLines(knex: KnexType, history: HistoryLevel, pageRows?: number): Promise<string[]> {
  const lines: string[] = [];
  await ExportDatabase(knex, (line) => void lines.push(line), { history, version: "test", now: 1000, pageRows });
  return lines;
}

async function* iterate(lines: string[]): AsyncGenerator<string> {
  for (const line of lines) yield line;
}

async function rowsOf(knex: KnexType, table: string): Promise<Row[]> {
  const spec = BACKUP_TABLES.find((t) => t.table === table);
  let q = knex(table).select("*");
  for (const column of spec?.key ?? []) q = q.orderBy(column);
  return (await q) as Row[];
}

let source: KnexType;
let target: KnexType;

beforeEach(async () => {
  source = memory();
  target = memory();
  await source.migrate.latest(migrationsUpTo());
  await populate(source);
});

afterEach(async () => {
  await source.destroy();
  await target.destroy();
});

describe("the table list", () => {
  it("classifies every table the migrations create", async () => {
    const known = new Set([...BACKUP_TABLES.map((t) => t.table), ...Object.keys(SKIPPED_TABLES)]);
    expect((await tableNames(source)).filter((name) => !known.has(name))).toEqual([]);
  });

  it("reads each table in its primary key order", async () => {
    const names = new Set(await tableNames(source));
    for (const spec of BACKUP_TABLES.filter((t) => names.has(t.table))) {
      const info = (await source.raw(`PRAGMA table_info("${spec.table}")`)) as Array<{ name: string; pk: number }>;
      const pk = info
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);
      expect([spec.table, [...spec.key].sort()]).toEqual([spec.table, [...pk].sort()]);
    }
  });

  it("lists every parent before its children", async () => {
    const position = new Map(BACKUP_TABLES.map((t, i) => [t.table, i]));
    for (const spec of BACKUP_TABLES) {
      if (!(await source.schema.hasTable(spec.table))) continue;
      const keys = (await source.raw(`PRAGMA foreign_key_list("${spec.table}")`)) as Array<{ table: string }>;
      for (const fk of keys) {
        expect([spec.table, fk.table, (position.get(fk.table) ?? Infinity) < position.get(spec.table)!]).toEqual([
          spec.table,
          fk.table,
          true,
        ]);
      }
    }
  });
});

describe("export and import", () => {
  it("restores configuration and records into an empty database, without history or sign-ins", async () => {
    const lines = await exportLines(source, "none");
    const summary = await ImportDatabase(target, iterate(lines), OPTIONS);

    expect(summary.schema).toBe(LATEST);
    for (const spec of TablesFor("none")) {
      if (!(await source.schema.hasTable(spec.table))) continue;
      expect([spec.table, await rowsOf(target, spec.table)]).toEqual([spec.table, await rowsOf(source, spec.table)]);
    }
    expect(await target("site_data").where({ key: "title" }).first("value")).toEqual({ value: "Restored status" });
    expect(await target("monitoring_data").count({ n: "*" })).toEqual([{ n: 0 }]);
    expect(await target("monitor_rollup_1d").count({ n: "*" })).toEqual([{ n: 0 }]);
    expect(await target("sessions").count({ n: "*" })).toEqual([{ n: 0 }]);
  });

  it("carries rollups without raw samples at the rollups level", async () => {
    await ImportDatabase(target, iterate(await exportLines(source, "rollups")), OPTIONS);
    expect(await rowsOf(target, "monitor_rollup_1d")).toEqual(await rowsOf(source, "monitor_rollup_1d"));
    expect(await rowsOf(target, "rollup_state")).toEqual(await rowsOf(source, "rollup_state"));
    expect(await target("monitoring_data").count({ n: "*" })).toEqual([{ n: 0 }]);
  });

  it("carries raw samples and logs at the all level, a page at a time", async () => {
    const lines = await exportLines(source, "all", 2);
    expect(lines.filter((l) => l.startsWith('{"t":"monitoring_data"'))).toHaveLength(6);
    await ImportDatabase(target, iterate(lines), OPTIONS);
    expect(await rowsOf(target, "monitoring_data")).toEqual(await rowsOf(source, "monitoring_data"));
    expect(await rowsOf(target, "audit_log")).toEqual(await rowsOf(source, "audit_log"));
    expect(await target("sessions").count({ n: "*" })).toEqual([{ n: 0 }]);
  });

  it("writes an older export at its own schema, then runs this release's newer migrations over it", async () => {
    const older = MigrationName(ALL[ALL.length - 3]);
    const old = memory();
    try {
      await old.migrate.latest(migrationsUpTo(older));
      await populate(old);
      const lines = await exportLines(old, "none");
      expect(JSON.parse(lines[0]).schema).toBe(older);

      const summary = await ImportDatabase(target, iterate(lines), OPTIONS);
      expect(summary.schema).toBe(LATEST);
      expect(await target("monitors").pluck("tag")).toEqual(["api", "web"]);
      expect(await target("maintenances").pluck("title")).toEqual(["Upgrade"]);
    } finally {
      await old.destroy();
    }
  });

  it("leaves generated columns out of the file", async () => {
    await source.schema.alterTable("incidents", (t) => t.text("search_tsv"));
    await source("incidents").update({ search_tsv: "'api':1" });
    const line = (await exportLines(source, "none")).find((l) => l.startsWith('{"t":"incidents"'))!;
    expect(JSON.parse(line).r).not.toHaveProperty("search_tsv");
  });

  it("writes values every dialect can insert again", () => {
    expect(
      PortableRow({
        at: new Date(Date.UTC(2026, 11, 1, 9, 30, 5, 120)),
        on: true,
        off: false,
        settings: { a: [1] },
        big: 9007199254740993n,
        text: "x",
        none: null,
      }),
    ).toEqual({
      at: "2026-12-01 09:30:05.120",
      on: 1,
      off: 0,
      settings: '{"a":[1]}',
      big: "9007199254740993",
      text: "x",
      none: null,
    });
  });

  it("refuses to export a database that was never migrated", async () => {
    await expect(exportLines(target, "none")).rejects.toThrow(/no Kener schema/);
  });
});

describe("import refuses", () => {
  it("an export from a schema this release does not know, before touching the target", async () => {
    const lines = await exportLines(source, "none");
    lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), schema: "29990101000000_future" });
    await expect(ImportDatabase(target, iterate(lines), OPTIONS)).rejects.toThrow(/does not know/);
    expect(await target.schema.hasTable("users")).toBe(false);
  });

  it("a target that is ahead of the export", async () => {
    const older = MigrationName(ALL[ALL.length - 2]);
    const lines = await exportLines(source, "none");
    lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), schema: older });
    await target.migrate.latest(migrationsUpTo());
    await expect(ImportDatabase(target, iterate(lines), OPTIONS)).rejects.toThrow(/newer than the export/);
  });

  it("a target that already has users, and leaves it as it was", async () => {
    await target.migrate.latest(migrationsUpTo());
    await target("users").insert({ id: 1, email: "live@example.com", name: "Live", password_hash: "x" });
    await expect(ImportDatabase(target, iterate(await exportLines(source, "none")), OPTIONS)).rejects.toThrow(
      /already has users/,
    );
    expect(await target("users").pluck("email")).toEqual(["live@example.com"]);
  });

  it("a file in another format", async () => {
    const lines = await exportLines(source, "none");
    lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), kener_export: 2 });
    await expect(ImportDatabase(target, iterate(lines), OPTIONS)).rejects.toThrow(/format 2/);
  });

  it("a file that is not an export", async () => {
    await expect(ImportDatabase(target, iterate(["hello"]), OPTIONS)).rejects.toThrow(ImportError);
  });

  describe("and rolls back", () => {
    let siteDataRows: number;

    beforeEach(async () => {
      await target.migrate.latest(migrationsUpTo());
      siteDataRows = (await target("site_data").pluck("id")).length;
    });

    async function unchanged() {
      expect(await target("monitors").count({ n: "*" })).toEqual([{ n: 0 }]);
      expect(await target("site_data").pluck("id")).toHaveLength(siteDataRows);
    }

    it("a file cut short", async () => {
      const lines = await exportLines(source, "none");
      await expect(ImportDatabase(target, iterate(lines.slice(0, -1)), OPTIONS)).rejects.toThrow(/incomplete/);
      await unchanged();
    });

    it("a file whose rows do not add up to its end line", async () => {
      const lines = await exportLines(source, "none");
      const end = JSON.parse(lines[lines.length - 1]);
      end.rows.monitors = 3;
      lines[lines.length - 1] = JSON.stringify(end);
      await expect(ImportDatabase(target, iterate(lines), OPTIONS)).rejects.toThrow(/end line says 3/);
      await unchanged();
    });

    it("a file with rows of a table its level does not carry", async () => {
      const lines = await exportLines(source, "all");
      lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), history: "none" });
      await expect(ImportDatabase(target, iterate(lines), OPTIONS)).rejects.toThrow(/does not carry/);
      await unchanged();
    });
  });
});

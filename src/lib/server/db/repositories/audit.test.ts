import { afterAll, beforeAll, describe, expect, it } from "vitest";
import knex, { type Knex } from "knex";
import { AUDIT_RETENTION_FLOOR_DAYS, AuditRepository } from "./audit";
import { runWithOrg } from "../orgContext";

// Audit retention on SQLite and MySQL, where prune is a plain delete (KENER-33).
// Retention is the instance's, so a prune removes every org's old rows, from
// whichever org it is called. Postgres: rowLevelSecurity.pg.test.ts.

describe("AuditRepository.prune", () => {
  let db: Knex;

  beforeAll(async () => {
    db = knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
    await db.schema.createTable("audit_log", (table) => {
      table.increments("id").primary();
      table.integer("org_id").notNullable();
      table.integer("ts").notNullable();
    });
    await db("audit_log").insert([
      { org_id: 1, ts: 100 },
      { org_id: 1, ts: 5000 },
      { org_id: 2, ts: 100 },
      { org_id: 2, ts: 5000 },
    ]);
  });

  afterAll(async () => {
    await db.destroy();
  });

  it("removes every org's rows older than the cutoff, and nothing newer", async () => {
    const removed = await runWithOrg(1, () => new AuditRepository(db).prune(1000));
    expect(removed).toBe(2);
    expect(await db("audit_log").select("org_id", "ts").orderBy(["org_id", "ts"])).toEqual([
      { org_id: 1, ts: 5000 },
      { org_id: 2, ts: 5000 },
    ]);
  });

  it("never removes rows younger than the floor, whatever the cutoff", async () => {
    const now = Math.floor(Date.now() / 1000);
    const day = 86400;
    await db("audit_log").del();
    await db("audit_log").insert([
      { org_id: 1, ts: now - (AUDIT_RETENTION_FLOOR_DAYS + 1) * day },
      { org_id: 2, ts: now - (AUDIT_RETENTION_FLOOR_DAYS - 1) * day },
      { org_id: 2, ts: now },
    ]);
    const removed = await runWithOrg(1, () => new AuditRepository(db).prune(2147483647));
    expect(removed).toBe(1);
    expect(await db("audit_log").select("org_id", "ts").orderBy("ts")).toEqual([
      { org_id: 2, ts: now - (AUDIT_RETENTION_FLOOR_DAYS - 1) * day },
      { org_id: 2, ts: now },
    ]);
  });
});

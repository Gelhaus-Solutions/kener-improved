import { describe, expect, it } from "vitest";
import { runAcrossOrgs, runWithOrg } from "./orgContext";
import {
  ALL_ORGS,
  ORG_SETTING,
  appKnexConfig,
  bindOrgSetting,
  currentOrgSettingValue,
  ownerKnexConfig,
  policyCheck,
  policyUsing,
  roleFromUrl,
  rowLevelSecurityRequested,
} from "./rowLevelSecurity";

// KENER-33. The mechanism, without a database: what the setting is in each
// context, and that a pooled connection carries it before every statement.
// rowLevelSecurity.pg.test.ts is the end-to-end half, against real Postgres.

/** A pg client stand-in that records what reaches the wire, in order. */
function fakeClient() {
  const sent: string[] = [];
  const client = {
    query(...args: unknown[]) {
      const first = args[0] as string | { text: string; values?: unknown[] };
      sent.push(typeof first === "string" ? first : `${first.text} ${JSON.stringify(first.values ?? [])}`);
      const callback = args.find((a) => typeof a === "function") as ((e: unknown) => void) | undefined;
      callback?.(null);
      return undefined;
    },
  };
  return { client, sent };
}

const setTo = (value: string) => `select set_config($1, $2, false) ${JSON.stringify([ORG_SETTING, value])}`;

describe("the org a connection carries", () => {
  it("is nothing outside any org, the org inside one, and every org across them", async () => {
    expect(currentOrgSettingValue()).toBe("");
    expect(await runWithOrg(7, async () => currentOrgSettingValue())).toBe("7");
    expect(await runAcrossOrgs(async () => currentOrgSettingValue())).toBe(ALL_ORGS);
    expect(await runWithOrg(7, () => runAcrossOrgs(async () => currentOrgSettingValue()))).toBe(ALL_ORGS);
  });

  it("is the context's even for a builder returned unawaited, which runs when awaited", async () => {
    // A knex builder is a thenable: the statement is sent from its `then`.
    const builder = () =>
      ({ then: (resolve: (v: string) => void) => resolve(currentOrgSettingValue()) }) as unknown as Promise<string>;
    expect(await runAcrossOrgs(builder)).toBe(ALL_ORGS);
    expect(await runWithOrg(9, builder)).toBe("9");
  });
});

describe("bindOrgSetting", () => {
  it("sets the org before the statement, and only when it changes", async () => {
    const { client, sent } = fakeClient();
    bindOrgSetting(client);

    await runWithOrg(1, async () => {
      client.query("select 1");
      client.query("select 2");
    });
    await runWithOrg(2, async () => {
      client.query("select 3");
    });
    client.query("select 4");

    expect(sent).toEqual([setTo("1"), "select 1", "select 2", setTo("2"), "select 3", setTo(""), "select 4"]);
  });

  it("sets it again after a rollback, which can undo it", async () => {
    const { client, sent } = fakeClient();
    bindOrgSetting(client);

    await runWithOrg(3, async () => {
      client.query({ text: "BEGIN;" });
      client.query("select 1");
      client.query({ text: "ROLLBACK TO SAVEPOINT trx2" });
      client.query("select 2");
    });

    expect(sent).toEqual([
      `${setTo("3")}`,
      `BEGIN; []`,
      "select 1",
      `ROLLBACK TO SAVEPOINT trx2 []`,
      setTo("3"),
      "select 2",
    ]);
  });

  it("forgets the value when setting it fails", () => {
    const sent: string[] = [];
    let fail = true;
    const client = {
      query(...args: unknown[]) {
        const first = args[0] as string | { text: string };
        sent.push(typeof first === "string" ? first : first.text);
        const callback = args.find((a) => typeof a === "function") as ((e: unknown) => void) | undefined;
        if (callback) {
          callback(fail ? new Error("connection lost") : null);
          fail = false;
        }
      },
    };
    bindOrgSetting(client, () => "5");
    client.query("select 1");
    client.query("select 2");
    expect(sent.filter((s) => s.startsWith("select set_config"))).toHaveLength(2);
  });
});

describe("rowLevelSecurityRequested", () => {
  it("is opt-in", () => {
    expect(rowLevelSecurityRequested({})).toBe(false);
    expect(rowLevelSecurityRequested({ KENER_POSTGRES_RLS: "false" })).toBe(false);
    expect(rowLevelSecurityRequested({ KENER_POSTGRES_RLS: "yes" })).toBe(false);
    expect(rowLevelSecurityRequested({ KENER_POSTGRES_RLS: "TRUE" })).toBe(true);
    expect(rowLevelSecurityRequested({ KENER_POSTGRES_RLS: "1" })).toBe(true);
  });
});

describe("appKnexConfig", () => {
  const ownerAfterCreate = () => undefined;
  const pg = {
    client: "pg",
    connection: { connectionString: "postgresql://owner:pw@db/kener", keepAlive: true },
    pool: { min: 0, max: 10, afterCreate: ownerAfterCreate },
  };

  it("leaves every other dialect alone", () => {
    const sqlite = { client: "better-sqlite3", connection: { filename: ":memory:" } };
    expect(appKnexConfig(sqlite, { KENER_POSTGRES_RLS: "true", DATABASE_APP_URL: "postgresql://app@db/kener" })).toBe(
      sqlite,
    );
    expect(appKnexConfig(null, { KENER_POSTGRES_RLS: "true" })).toBeNull();
  });

  it("is the owner's config, unchanged, with neither setting", () => {
    expect(appKnexConfig(pg, {})).toBe(pg);
  });

  it("connects as the app role, keeping the other connection options", () => {
    const cfg = appKnexConfig(pg, { DATABASE_APP_URL: "postgresql://kener_app:pw@db/kener" });
    expect(cfg.connection).toEqual({ connectionString: "postgresql://kener_app:pw@db/kener", keepAlive: true });
    expect(cfg.pool.max).toBe(10);
    // RLS off: the owner's start value is harmless and kept.
    expect(cfg.pool.afterCreate).toBe(ownerAfterCreate);
    expect(pg.connection.connectionString).toBe("postgresql://owner:pw@db/kener");
  });

  it("with RLS on, never lets an app connection start at every org", async () => {
    const cfg = appKnexConfig(pg, { KENER_POSTGRES_RLS: "true" });
    expect(cfg.pool.afterCreate).not.toBe(ownerAfterCreate);

    const { client, sent } = fakeClient();
    const started = await new Promise<unknown>((resolve, reject) =>
      (cfg.pool.afterCreate as unknown as (c: unknown, d: (e: Error | null, c: unknown) => void) => void)(
        { query: (text: string, values: unknown[]) => Promise.resolve(client.query(text, values)) },
        (error, conn) => (error ? reject(error) : resolve(conn)),
      ),
    );
    expect(sent).toEqual([`select set_config($1, $2, false)`]);
    // And from then on it follows the org.
    await runWithOrg(4, async () => (started as { query: (s: string) => void }).query("select 1"));
    expect(sent.at(-1)).toBe("select 1");
    expect(sent).toContain(setTo("4"));
  });
});

describe("ownerKnexConfig", () => {
  const pg = { client: "pg", connection: {}, pool: { min: 2, max: 10 } };
  it("exists only when the app has a role of its own", () => {
    expect(ownerKnexConfig(pg, {})).toBeNull();
    expect(ownerKnexConfig(pg, { DATABASE_APP_URL: "postgresql://app@db/k" })?.pool).toEqual({ min: 0, max: 1 });
    expect(ownerKnexConfig({ client: "mysql2" }, { DATABASE_APP_URL: "postgresql://app@db/k" })).toBeNull();
  });
});

describe("roleFromUrl", () => {
  it("reads the login, decoded", () => {
    expect(roleFromUrl("postgresql://kener%5Fapp:pw@db:5432/kener")).toBe("kener_app");
    expect(roleFromUrl("postgresql://db/kener")).toBeNull();
    expect(roleFromUrl("not a url")).toBeNull();
    expect(roleFromUrl(undefined)).toBeNull();
  });
});

describe("the policy", () => {
  it("lets every org read region 0 and no other instance row", () => {
    expect(policyUsing("regions")).toContain("org_id IS NULL");
    expect(policyUsing("monitors")).not.toContain("IS NULL");
    expect(policyCheck("regions")).not.toContain("IS NULL");
  });

  it("confines a child table without org_id to rows whose parent the org can see", () => {
    for (const table of ["webhook_endpoint_events", "webhook_endpoint_scopes"]) {
      const expected = `(EXISTS (SELECT 1 FROM "webhook_endpoints" p WHERE p.id = "${table}"."endpoint_id"))`;
      expect(policyUsing(table)).toBe(expected);
      expect(policyCheck(table)).toBe(expected);
    }
  });
});

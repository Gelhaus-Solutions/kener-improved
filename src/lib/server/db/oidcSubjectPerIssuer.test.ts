import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Knex from "knex";
import type { Knex as KnexType } from "knex";

// The OIDC subject becomes unique per issuer, and existing subjects take the
// instance provider's issuer.

const migrations = import.meta.glob<KnexType.Migration>("/migrations/*.ts", { eager: true });
const MIGRATION = "/migrations/20261206120000_oidc_subject_per_issuer.ts";
const BEFORE = Object.keys(migrations)
  .filter((name) => name < MIGRATION)
  .sort();

async function freshDatabase(): Promise<KnexType> {
  const knex = Knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });
  for (const name of BEFORE) await migrations[name].up(knex);
  return knex;
}

async function addUser(knex: KnexType, email: string, sub: string | null): Promise<void> {
  await knex("users").insert({ email, name: email, password_hash: "", auth_provider: "oidc", oidc_sub: sub });
}

describe("20261206120000_oidc_subject_per_issuer", () => {
  let knex: KnexType;

  beforeAll(async () => {
    knex = await freshDatabase();
    await knex("site_data")
      .insert({
        org_id: 0,
        key: "oidcSettings",
        value: JSON.stringify({ issuer_url: "https://auth.example.com/application/o/kener/" }),
        data_type: "object",
      })
      .onConflict(["org_id", "key"])
      .merge();
    await addUser(knex, "a@example.com", "sub-a");
    await addUser(knex, "local@example.com", null);
    await migrations[MIGRATION].up(knex);
  });

  afterAll(async () => {
    await knex.destroy();
  });

  it("gives existing subjects the instance provider's issuer, without the trailing slash", async () => {
    const row = await knex("users").where({ email: "a@example.com" }).first();
    expect(row.oidc_issuer).toBe("https://auth.example.com/application/o/kener");
    const local = await knex("users").where({ email: "local@example.com" }).first();
    expect(local.oidc_issuer).toBeNull();
  });

  it("lets two providers use the same subject", async () => {
    await knex("users").insert({
      email: "b@example.com",
      name: "b",
      password_hash: "",
      auth_provider: "oidc",
      oidc_issuer: "https://id.other.example",
      oidc_sub: "sub-a",
    });
    expect(await knex("users").where({ oidc_sub: "sub-a" }).count({ n: "*" })).toEqual([{ n: 2 }]);
  });

  it("still refuses the same subject twice from one provider", async () => {
    await expect(
      knex("users").insert({
        email: "c@example.com",
        name: "c",
        password_hash: "",
        auth_provider: "oidc",
        oidc_issuer: "https://id.other.example",
        oidc_sub: "sub-a",
      }),
    ).rejects.toThrow(/UNIQUE/);
  });

  it("runs again without changing anything", async () => {
    await migrations[MIGRATION].up(knex);
    const row = await knex("users").where({ email: "a@example.com" }).first();
    expect(row.oidc_issuer).toBe("https://auth.example.com/application/o/kener");
  });

  it("leaves subjects without an issuer when the instance had no provider", async () => {
    const empty = await freshDatabase();
    await empty("site_data").where({ org_id: 0, key: "oidcSettings" }).del();
    await addUser(empty, "a@example.com", "sub-a");
    await migrations[MIGRATION].up(empty);
    expect((await empty("users").first()).oidc_issuer).toBeNull();
    await empty.destroy();
  });
});

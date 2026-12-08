import { afterAll, beforeAll, describe, expect, it } from "vitest";
import knex, { type Knex } from "knex";
import { UsersRepository } from "./users";
import { runWithOrg } from "../orgContext";

// Role ids are global: `admin` is org 1's, `o2_member` org 2's. A `users_roles`
// row in org 2 that names org 1's `admin` (the OIDC fallback wrote such rows)
// must grant nothing in org 2.

describe("UsersRepository role lookups across orgs", () => {
  let db: Knex;
  let repo: UsersRepository;
  const USER = 5;

  beforeAll(async () => {
    db = knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });

    await db.schema.createTable("users", (t) => {
      t.increments("id").primary();
      t.string("email").notNullable().unique();
      t.string("name").notNullable();
      t.string("password_hash").notNullable().defaultTo("x");
      t.integer("is_active").defaultTo(1);
      t.integer("is_verified").defaultTo(0);
      t.string("is_owner").defaultTo("NO");
      t.string("auth_provider").notNullable().defaultTo("local");
      t.string("oidc_issuer").nullable();
      t.string("oidc_sub").nullable();
      t.timestamp("created_at").defaultTo(db.fn.now());
      t.timestamp("updated_at").defaultTo(db.fn.now());
    });
    await db.schema.createTable("roles", (t) => {
      t.string("id").primary();
      t.integer("org_id").notNullable();
      t.string("status").notNullable();
    });
    await db.schema.createTable("users_roles", (t) => {
      t.string("roles_id").notNullable();
      t.integer("users_id").notNullable();
      t.integer("org_id").notNullable();
      t.timestamp("created_at").defaultTo(db.fn.now());
      t.timestamp("updated_at").defaultTo(db.fn.now());
    });
    await db.schema.createTable("roles_permissions", (t) => {
      t.string("roles_id").notNullable();
      t.string("permissions_id").notNullable();
      t.integer("org_id").notNullable();
      t.string("status").notNullable();
    });

    await db("users").insert({ id: USER, email: "eve@example.com", name: "Eve" });
    await db("roles").insert([
      { id: "admin", org_id: 1, status: "ACTIVE" },
      { id: "o2_member", org_id: 2, status: "ACTIVE" },
    ]);
    await db("roles_permissions").insert([
      { roles_id: "admin", permissions_id: "users.write", org_id: 1, status: "ACTIVE" },
      { roles_id: "o2_member", permissions_id: "monitors.read", org_id: 2, status: "ACTIVE" },
      // A grant stamped with the wrong org, naming org 2's role.
      { roles_id: "o2_member", permissions_id: "settings.write", org_id: 1, status: "ACTIVE" },
    ]);
    await db("users_roles").insert([
      { roles_id: "o2_member", users_id: USER, org_id: 2 },
      { roles_id: "admin", users_id: USER, org_id: 2 },
    ]);

    repo = new UsersRepository(db);
  });

  afterAll(async () => {
    await db.destroy();
  });

  it("does not return another org's role", async () => {
    expect(await runWithOrg(2, () => repo.getUserRoleIds(USER))).toEqual(["o2_member"]);
  });

  it("grants no permission through another org's role or a grant stamped with another org", async () => {
    expect(await runWithOrg(2, () => repo.getUserPermissionIds(USER))).toEqual(["monitors.read"]);
  });

  it("shows only this org's roles on the user record", async () => {
    expect((await runWithOrg(2, () => repo.getUserById(USER)))?.role_ids).toEqual(["o2_member"]);
  });

  it("shows only this org's roles in a role's member list", async () => {
    const users = await runWithOrg(2, () => repo.getUsersByRoleId("o2_member"));
    expect(users.map((u) => u.role_ids)).toEqual([["o2_member"]]);
  });

  it("finds nothing in the org the foreign role belongs to", async () => {
    expect(await runWithOrg(1, () => repo.getUserRoleIds(USER))).toEqual([]);
    expect(await runWithOrg(1, () => repo.getUserPermissionIds(USER))).toEqual([]);
  });

  it("removes every row the user has in the org, the foreign role's included", async () => {
    await db("users_roles").insert({ roles_id: "admin", users_id: USER, org_id: 1 });
    expect(await runWithOrg(2, () => repo.removeUserRoles(USER))).toBe(2);
    const left = await db("users_roles").where("users_id", USER).select("roles_id", "org_id");
    expect(left).toEqual([{ roles_id: "admin", org_id: 1 }]);
  });
});

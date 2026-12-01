import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// KENER-80: a commander and a comms lead per incident, and the handoff log.

vi.mock("$lib/server/db/db", async () => {
  const { default: DbImpl } = await import("$lib/server/db/dbimpl");
  return {
    default: new DbImpl({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true }),
  };
});

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { AssignIncidentRole, GetIncidentRoles, IncidentRoleError } from "./roles";
import assignAction from "../manage/actions/incidents/assignIncidentRole";
import getAction from "../manage/actions/incidents/getIncidentRoles";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const unscoped = (db as unknown as { knex: Knex }).knex;
let incidentId: number;

beforeAll(async () => {
  enterOrg(DEFAULT_ORG_ID);
  await knex.migrate.latest({
    migrationSource: {
      getMigrations: async () => Object.keys(migrations).sort(),
      getMigrationName: (name: string) => name.slice("/migrations/".length),
      getMigration: async (name: string) => migrations[name],
    },
  });
  await unscoped("users").insert([
    { id: 7, email: "lead@example.com", name: "Lead", password_hash: "x" },
    { id: 9, email: "outsider@example.com", name: "Outsider", password_hash: "x" },
  ]);
  await unscoped("org_members").insert({ org_id: DEFAULT_ORG_ID, user_id: 7 });
});

beforeEach(async () => {
  await knex("incident_roles").del();
  await knex("incidents").del();
  [incidentId] = await knex("incidents").insert({ title: "Checkout down", start_date_time: 1000 });
});

afterAll(async () => {
  await knex.destroy();
});

describe("incident roles", () => {
  it("hands a role to a member and back, keeping every handoff", async () => {
    const assigned = await AssignIncidentRole({ incidentId, role: "COMMANDER", userId: 7, assignedBy: 7 });
    expect(assigned.current).toEqual({
      COMMANDER: { user_id: 7, name: "Lead", assigned_at: expect.any(Number) },
      COMMS: null,
    });

    const released = await AssignIncidentRole({
      incidentId,
      role: "COMMANDER",
      userId: null,
      assignedBy: 7,
      note: "  Shift over  ",
    });
    expect(released.current.COMMANDER).toBeNull();
    expect(released.log.map(({ role, user_id, name, note }) => ({ role, user_id, name, note }))).toEqual([
      { role: "COMMANDER", user_id: 7, name: "Lead", note: null },
      { role: "COMMANDER", user_id: null, name: null, note: "Shift over" },
    ]);
  });

  it("refuses an unknown role, a user from outside the org, and an incident that does not exist", async () => {
    await expect(AssignIncidentRole({ incidentId, role: "SCRIBE", userId: 7, assignedBy: 7 })).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/COMMANDER, COMMS/),
    });
    await expect(AssignIncidentRole({ incidentId, role: "COMMS", userId: 9, assignedBy: 7 })).rejects.toBeInstanceOf(
      IncidentRoleError,
    );
    await expect(
      AssignIncidentRole({ incidentId: 99999, role: "COMMS", userId: 7, assignedBy: 7 }),
    ).rejects.toMatchObject({ status: 404 });
    expect((await GetIncidentRoles(incidentId))?.log).toEqual([]);
  });

  it("goes with the incident when it is deleted", async () => {
    await AssignIncidentRole({ incidentId, role: "COMMS", userId: 7, assignedBy: 7 });
    await knex("incidents").where({ id: incidentId }).del();
    expect(await knex("incident_roles").count({ n: "*" })).toEqual([{ n: 0 }]);
  });
});

describe("the dashboard actions", () => {
  it("record the session as the assigner and turn refusals into 400 and 404", async () => {
    const ctx = { user: { id: 7 } } as never;
    const roles = await assignAction.handler({ id: incidentId, role: "COMMS", user_id: "7" }, ctx);
    expect(roles.log).toEqual([expect.objectContaining({ role: "COMMS", user_id: 7, assigned_by_user_id: 7 })]);

    await expect(assignAction.handler({ id: incidentId, role: "COMMS", user_id: 9 }, ctx)).rejects.toMatchObject({
      status: 400,
    });
    await expect(assignAction.handler({ id: incidentId, role: "COMMS", user_id: "x" }, ctx)).rejects.toMatchObject({
      status: 400,
    });
    await expect(getAction.handler({ incident_id: 99999 })).rejects.toMatchObject({ status: 404 });
    await expect(getAction.handler({ incident_id: incidentId })).resolves.toMatchObject({
      current: { COMMS: { user_id: 7 } },
    });
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// KENER-79 (C8): related links on an incident.

// TEST_DATABASE_URL=postgresql://… or mysql://… runs this file on that engine instead of in-memory SQLite.
vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});
vi.mock("$lib/server/db/db", async () => {
  const { default: DbImpl } = await import("$lib/server/db/dbimpl");
  if (process.env.TEST_DATABASE_URL) {
    const { default: knexOb } = await import("../../../../knexfile");
    return { default: new DbImpl(knexOb) };
  }
  return {
    default: new DbImpl({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true }),
  };
});
vi.mock("$lib/server/cache/cache", () => ({
  getCache: async (_key: string, fetcher?: () => unknown) => (fetcher ? await fetcher() : null),
  setCache: async () => {},
  deleteCache: async () => {},
}));
vi.mock("$lib/server/queues/subscriberQueue", () => ({ default: { push: vi.fn() } }));
vi.mock("$lib/server/queues/eventRelayQueue", () => ({ nudge: async () => {} }));

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { DeleteIncident } from "$lib/server/controllers/incidentController";
import {
  AddIncidentLink,
  DeleteIncidentLink,
  GetIncidentLinks,
  GetPublicIncidentLinksFor,
  IncidentLinkError,
  UpdateIncidentLink,
} from "./links";
import { ActionError } from "$lib/server/manage/types";
import { resolvedPermission } from "$lib/server/manage/middleware/authorize";
import getIncidentLinks from "$lib/server/manage/actions/incidentLinks/getIncidentLinks";
import saveIncidentLink from "$lib/server/manage/actions/incidentLinks/saveIncidentLink";
import deleteIncidentLink from "$lib/server/manage/actions/incidentLinks/deleteIncidentLink";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const client = knex.client.config.client as string;

const insertIncident = async (title: string): Promise<number> => {
  const row = { title, state: "INVESTIGATING", status: "OPEN", incident_type: "INCIDENT", is_global: "YES" };
  const values = { ...row, start_date_time: Math.floor(Date.now() / 1000) };
  const [result]: (number | { id: number })[] =
    client === "mysql2" ? await knex("incidents").insert(values) : await knex("incidents").insert(values, ["id"]);
  return typeof result === "object" ? result.id : result;
};

const updatedEvents = async () =>
  (await knex("event_outbox").where({ type: "incident.updated" }).orderBy("id")).map((row) => ({
    aggregate_id: String(row.aggregate_id),
    diff: typeof row.diff === "string" ? JSON.parse(row.diff) : row.diff,
  }));

const refusal = async (promise: Promise<unknown>) => {
  const err = await promise.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(IncidentLinkError);
  return err as IncidentLinkError;
};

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
});

beforeEach(async () => {
  await knex("event_outbox").del();
  await knex("incident_links").del();
  await knex("incidents").del();
  incidentId = await insertIncident("Checkout down");
});

afterAll(async () => {
  await knex.destroy();
});

describe("AddIncidentLink", () => {
  it("keeps a new link internal unless it is published", async () => {
    const internal = await AddIncidentLink(incidentId, { label: " OPS-1 ", url: "https://tracker.example/OPS-1" });
    expect(internal).toMatchObject({ label: "OPS-1", kind: "OTHER", is_public: false });

    await AddIncidentLink(incidentId, {
      label: "Vendor advisory",
      url: "https://vendor.example/advisory",
      kind: "ADVISORY",
      is_public: true,
    });

    expect((await GetIncidentLinks(incidentId)).map((l) => l.label)).toEqual(["OPS-1", "Vendor advisory"]);
    expect((await GetIncidentLinks(incidentId, true)).map((l) => l.label)).toEqual(["Vendor advisory"]);
    const byIncident = await GetPublicIncidentLinksFor([incidentId]);
    expect(byIncident.get(incidentId)?.map((l) => l.kind)).toEqual(["ADVISORY"]);
  });

  it("refuses a missing label, a URL that is not http or https, an unknown kind and a non-boolean is_public", async () => {
    const url = "https://tracker.example/OPS-1";
    for (const input of [
      { url },
      { label: "  ", url },
      { label: "x".repeat(256), url },
      { label: "Ticket" },
      { label: "Ticket", url: "tracker.example/OPS-1" },
      { label: "Ticket", url: "javascript:alert(1)" },
      { label: "Ticket", url: "ftp://tracker.example/OPS-1" },
      { label: "Ticket", url: `https://tracker.example/${"a".repeat(2048)}` },
      { label: "Ticket", url, kind: "ticket" },
      { label: "Ticket", url, is_public: "YES" },
    ]) {
      expect((await refusal(AddIncidentLink(incidentId, input))).status).toBe(400);
    }
    expect(await knex("incident_links").select("id")).toEqual([]);
  });

  it("refuses an incident that does not exist", async () => {
    const err = await refusal(AddIncidentLink(incidentId + 1000, { label: "x", url: "https://example.com" }));
    expect(err.status).toBe(404);
  });

  it("emits incident.updated with the links before and after", async () => {
    await AddIncidentLink(incidentId, { label: "OPS-1", url: "https://tracker.example/OPS-1", kind: "TICKET" });
    const [event] = await updatedEvents();
    expect(event.aggregate_id).toBe(String(incidentId));
    expect(event.diff.before).toEqual({ links: [] });
    expect(event.diff.after.links).toMatchObject([{ label: "OPS-1", kind: "TICKET", is_public: false }]);
  });
});

describe("UpdateIncidentLink and DeleteIncidentLink", () => {
  it("publishes, edits and removes a link, emitting each time", async () => {
    const { id } = await AddIncidentLink(incidentId, { label: "Postmortem", url: "https://blog.example/pm" });

    const published = await UpdateIncidentLink(incidentId, id, { is_public: true, kind: "POSTMORTEM" });
    expect(published).toMatchObject({ label: "Postmortem", url: "https://blog.example/pm", is_public: true });

    const renamed = await UpdateIncidentLink(incidentId, id, { label: "What happened" });
    expect(renamed).toMatchObject({ label: "What happened", kind: "POSTMORTEM", is_public: true });

    await DeleteIncidentLink(incidentId, id);
    expect(await GetIncidentLinks(incidentId)).toEqual([]);
    expect((await updatedEvents()).map((e) => e.diff.after.links.length)).toEqual([1, 1, 1, 0]);
  });

  it("refuses a link of another incident and leaves it alone", async () => {
    const other = await insertIncident("Login errors");
    const { id } = await AddIncidentLink(other, { label: "Elsewhere", url: "https://example.com/elsewhere" });

    expect((await refusal(UpdateIncidentLink(incidentId, id, { label: "Hijacked" }))).status).toBe(404);
    expect((await refusal(DeleteIncidentLink(incidentId, id))).status).toBe(404);
    expect((await GetIncidentLinks(other)).map((l) => l.label)).toEqual(["Elsewhere"]);
  });

  it("refuses an edit that would break the link, and keeps it as it was", async () => {
    const { id } = await AddIncidentLink(incidentId, { label: "OPS-1", url: "https://tracker.example/OPS-1" });
    expect((await refusal(UpdateIncidentLink(incidentId, id, { url: "mailto:ops@example.com" }))).status).toBe(400);
    expect((await GetIncidentLinks(incidentId))[0].url).toBe("https://tracker.example/OPS-1");
  });
});

describe("deleting the incident", () => {
  it("takes its links with it", async () => {
    await AddIncidentLink(incidentId, { label: "OPS-1", url: "https://tracker.example/OPS-1" });
    await DeleteIncident(incidentId);
    expect(await knex("incident_links").select("id")).toEqual([]);
  });
});

describe("the dashboard actions", () => {
  it("need the incident permissions", () => {
    expect(resolvedPermission("getIncidentLinks", getIncidentLinks)).toBe("incidents.read");
    expect(resolvedPermission("saveIncidentLink", saveIncidentLink)).toBe("incidents.write");
    expect(resolvedPermission("deleteIncidentLink", deleteIncidentLink)).toBe("incidents.write");
  });

  it("add without a link_id, edit with one, and delete", async () => {
    const added = (await saveIncidentLink.handler({
      incident_id: String(incidentId),
      label: "OPS-1",
      url: "https://tracker.example/OPS-1",
    })) as { id: number };
    await saveIncidentLink.handler({ incident_id: incidentId, link_id: added.id, is_public: true });
    expect(await getIncidentLinks.handler({ incident_id: incidentId })).toMatchObject([
      { id: added.id, is_public: true },
    ]);
    await deleteIncidentLink.handler({ incident_id: incidentId, link_id: added.id });
    expect(await getIncidentLinks.handler({ incident_id: incidentId })).toEqual([]);
  });

  it("answer a refusal with its status", async () => {
    const bad = await Promise.resolve(saveIncidentLink.handler({ incident_id: incidentId, label: "x" })).catch(
      (e: unknown) => e,
    );
    expect(bad).toBeInstanceOf(ActionError);
    expect((bad as ActionError).status).toBe(400);
    const missing = await Promise.resolve(getIncidentLinks.handler({ incident_id: incidentId + 1000 })).catch(
      (e: unknown) => e,
    );
    expect((missing as ActionError).status).toBe(404);
  });
});

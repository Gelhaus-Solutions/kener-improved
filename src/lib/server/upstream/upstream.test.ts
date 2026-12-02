import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Knex } from "knex";

// KENER-73 (B8): upstream status feeds.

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
vi.mock("$lib/server/queues/eventRelayQueue", () => ({ nudge: async () => {} }));

import db from "$lib/server/db/db";
import { enterOrg, DEFAULT_ORG_ID } from "$lib/server/db/orgContext";
import { defaultOrgKnex } from "$lib/server/db/repositories/testSupport";
import { serializeAggregate } from "$lib/server/events/serializers/index";
import { resolvedPermission } from "$lib/server/manage/middleware/authorize";
import getUpstreamProviders from "$lib/server/manage/actions/upstream/getUpstreamProviders";
import saveUpstreamProvider from "$lib/server/manage/actions/upstream/saveUpstreamProvider";
import deleteUpstreamProvider from "$lib/server/manage/actions/upstream/deleteUpstreamProvider";
import { ActionError } from "$lib/server/manage/types";
import {
  DUE_SLACK_SECONDS,
  pollDueUpstreamProviders,
  pollUpstreamProvider,
  POLL_INTERVAL_SECONDS,
  type PollDeps,
} from "./poll";
import { DeleteUpstreamProvider, GetUpstreamProviders, SaveUpstreamProvider, UpstreamProviderError } from "./providers";
import type { UpstreamProviderRecord } from "../types/upstream";

const migrations = import.meta.glob<Knex.Migration>("/migrations/*.ts", { eager: true });
const knex = defaultOrgKnex((db as unknown as { knex: Knex }).knex);
const NOW = 1_800_000_000;

const open = {
  id: "inc1",
  name: "Elevated API errors",
  status: "investigating",
  impact: "major",
  shortlink: "https://stspg.io/abc",
  started_at: "2026-12-01T10:00:00Z",
  resolved_at: null,
};
const history = {
  id: "inc0",
  name: "Delayed webhooks",
  status: "resolved",
  impact: "minor",
  started_at: "2026-11-30T08:00:00Z",
  resolved_at: "2026-11-30T09:30:00Z",
};

const feed = (incidents: unknown[], init: ResponseInit = {}) =>
  new Response(JSON.stringify({ page: { id: "p" }, incidents }), {
    status: 200,
    headers: { "content-type": "application/json", etag: '"v1"' },
    ...init,
  });

const depsWith = (responses: Array<Response | Error>, allowed = true) => {
  const calls: Array<{ url: string; headers: Record<string, string>; redirect?: string }> = [];
  const deps: PollDeps = {
    fetch: (async (url: string, init?: RequestInit) => {
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, redirect: init?.redirect });
      const next = responses.shift();
      if (!next) throw new Error("unexpected fetch");
      if (next instanceof Error) throw next;
      return next;
    }) as unknown as typeof fetch,
    checkUrl: async () => (allowed ? { allowed: true, reason: null } : { allowed: false, reason: "private address" }),
    now: () => NOW,
  };
  return { deps, calls };
};

const events = async () =>
  (await knex("event_outbox").where("type", "like", "upstream.%").orderBy("id")).map((r) => r.type as string);

const provider = async (): Promise<UpstreamProviderRecord> => (await db.getUpstreamProviders())[0];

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
  await knex("upstream_incidents").del();
  await knex("upstream_providers").del();
  await SaveUpstreamProvider({ name: "GitHub", feed_url: "https://www.githubstatus.com" });
});

afterAll(async () => {
  await knex.destroy();
});

describe("pollUpstreamProvider", () => {
  it("records the feed, opens an event for what is open now and none for history", async () => {
    const { deps, calls } = depsWith([feed([open, history])]);
    expect(await pollUpstreamProvider(await provider(), deps)).toEqual({ opened: 1, resolved: 0, error: null });

    expect(calls[0].url).toBe("https://www.githubstatus.com/api/v2/incidents.json");
    expect(calls[0].redirect).toBe("manual");
    expect(calls[0].headers["If-None-Match"]).toBeUndefined();
    expect(await events()).toEqual(["upstream.incident_opened"]);
    expect(await provider()).toMatchObject({ last_polled_at: NOW, last_error: null, etag: '"v1"' });
    const [p] = await GetUpstreamProviders();
    expect(p.open_incidents).toMatchObject([{ name: "Elevated API errors", impact: "major" }]);
  });

  it("sends the ETag back, keeps state on 304 and emits once when an incident resolves", async () => {
    await pollUpstreamProvider(await provider(), depsWith([feed([open])]).deps);
    const notModified = depsWith([new Response(null, { status: 304 })]);
    await pollUpstreamProvider(await provider(), notModified.deps);
    expect(notModified.calls[0].headers["If-None-Match"]).toBe('"v1"');

    const resolved = { ...open, status: "resolved", resolved_at: "2026-12-01T11:00:00Z" };
    const outcome = await pollUpstreamProvider(await provider(), depsWith([feed([resolved])]).deps);
    expect(outcome).toEqual({ opened: 0, resolved: 1, error: null });
    await pollUpstreamProvider(await provider(), depsWith([feed([resolved])]).deps);
    const later = await pollUpstreamProvider(
      await provider(),
      depsWith([feed([{ ...resolved, status: "postmortem" }])]).deps,
    );
    expect(later).toEqual({ opened: 0, resolved: 0, error: null });

    expect(await events()).toEqual(["upstream.incident_opened", "upstream.incident_resolved"]);
    expect((await knex("upstream_incidents").first()).status).toBe("postmortem");
    expect(await knex("upstream_incidents").select("external_id")).toEqual([{ external_id: "inc1" }]);
  });

  it("reads a Google Cloud feed and sends Last-Modified back", async () => {
    await SaveUpstreamProvider({
      name: "Google Cloud",
      kind: "GOOGLE_CLOUD",
      feed_url: "https://status.cloud.google.com/incidents.json",
    });
    const gcp = (await db.getUpstreamProviders()).find((p) => p.kind === "GOOGLE_CLOUD")!;
    const body = [
      {
        id: "Ab12",
        begin: "2026-12-02T00:10:00+00:00",
        end: null,
        external_desc: "Cloud Storage elevated latency",
        severity: "high",
        uri: "incidents/Ab12",
      },
    ];
    const first = depsWith([
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "last-modified": "Wed, 02 Dec 2026 00:29:07 GMT" },
      }),
    ]);
    expect(await pollUpstreamProvider(gcp, first.deps)).toEqual({ opened: 1, resolved: 0, error: null });
    expect(first.calls[0].url).toBe("https://status.cloud.google.com/incidents.json");

    const again = depsWith([new Response(null, { status: 304 })]);
    await pollUpstreamProvider((await db.getUpstreamProviderById(gcp.id))!, again.deps);
    expect(again.calls[0].headers["If-Modified-Since"]).toBe("Wed, 02 Dec 2026 00:29:07 GMT");
    expect((await db.getUpstreamProviderById(gcp.id))!.last_modified).toBe("Wed, 02 Dec 2026 00:29:07 GMT");
  });

  it("serializes an upstream incident for webhooks", async () => {
    await pollUpstreamProvider(await provider(), depsWith([feed([open])]).deps);
    const [row] = await knex("upstream_incidents").select("id");
    expect(await serializeAggregate("upstream_incident", String(row.id))).toMatchObject({
      provider_name: "GitHub",
      name: "Elevated API errors",
      resolved_at: null,
      url: "https://stspg.io/abc",
    });
  });

  it("writes a broken feed to last_error and never throws", async () => {
    for (const [response, error] of [
      [new Response("<html>", { status: 200 }), "The feed is not JSON"],
      [new Response(null, { status: 301, headers: { location: "http://10.0.0.1/" } }), "The feed redirects (HTTP 301)"],
      [new Response("nope", { status: 503 }), "The feed answered HTTP 503"],
      [new Error("socket hang up"), "socket hang up"],
    ] as const) {
      const outcome = await pollUpstreamProvider(await provider(), depsWith([response]).deps);
      expect(outcome.error).toBe(error);
      expect((await provider()).last_error).toBe(error);
    }
    expect(await knex("upstream_incidents").select("id")).toEqual([]);
  });

  it("does not fetch a feed that resolves to a private address", async () => {
    const { deps, calls } = depsWith([feed([open])], false);
    expect((await pollUpstreamProvider(await provider(), deps)).error).toBe("private address");
    expect(calls).toEqual([]);
  });
});

describe("pollDueUpstreamProviders", () => {
  it("skips a provider polled within the interval and an inactive one", async () => {
    const due = POLL_INTERVAL_SECONDS - DUE_SLACK_SECONDS;
    await knex("upstream_providers").update({ last_polled_at: NOW - due + 1 });
    const recent = depsWith([]);
    await pollDueUpstreamProviders(recent.deps);
    expect(recent.calls).toEqual([]);

    // One scheduler tick later, even when this tick ran a second sooner than the last.
    await knex("upstream_providers").update({ last_polled_at: NOW - POLL_INTERVAL_SECONDS + 1 });
    const next = depsWith([feed([])]);
    await pollDueUpstreamProviders(next.deps);
    expect(next.calls).toHaveLength(1);

    await knex("upstream_providers").update({ last_polled_at: null, is_active: "NO" });
    const inactive = depsWith([]);
    await pollDueUpstreamProviders(inactive.deps);
    expect(inactive.calls).toEqual([]);
  });
});

describe("providers", () => {
  it("refuse a missing name, a feed that is not https and an unknown kind", async () => {
    for (const input of [
      { feed_url: "https://status.example.com" },
      { name: "X", feed_url: "http://status.example.com" },
      { name: "X", feed_url: "status.example.com" },
      { name: "X", feed_url: "https://status.example.com", kind: "INSTATUS" },
      { name: "X", feed_url: "https://status.example.com", is_active: "YES" },
    ]) {
      const err = await SaveUpstreamProvider(input).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UpstreamProviderError);
    }
    expect((await GetUpstreamProviders()).map((p) => p.name)).toEqual(["GitHub"]);
  });

  it("forget the ETag when the feed changes and take their incidents with them on delete", async () => {
    await pollUpstreamProvider(await provider(), depsWith([feed([open])]).deps);
    const { id } = await provider();
    await SaveUpstreamProvider({ name: "GitHub status" }, id);
    expect(await provider()).toMatchObject({ name: "GitHub status", etag: '"v1"' });
    await SaveUpstreamProvider({ feed_url: "https://www.githubstatus.com/api/v2/summary.json" }, id);
    expect((await provider()).etag).toBeNull();

    await DeleteUpstreamProvider(id);
    expect(await knex("upstream_incidents").select("id")).toEqual([]);
  });

  it("are reached through dashboard actions under the monitor permissions", async () => {
    expect(resolvedPermission("getUpstreamProviders", getUpstreamProviders)).toBe("monitors.read");
    expect(resolvedPermission("saveUpstreamProvider", saveUpstreamProvider)).toBe("monitors.write");
    expect(resolvedPermission("deleteUpstreamProvider", deleteUpstreamProvider)).toBe("monitors.write");

    const added = (await saveUpstreamProvider.handler({ name: "Stripe", feed_url: "https://status.stripe.com" })) as {
      id: number;
    };
    await saveUpstreamProvider.handler({ id: added.id, is_active: false });
    expect(await getUpstreamProviders.handler()).toMatchObject([
      { name: "GitHub" },
      { name: "Stripe", is_active: false },
    ]);
    await deleteUpstreamProvider.handler({ id: added.id });
    const missing = await Promise.resolve(deleteUpstreamProvider.handler({ id: added.id })).catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(ActionError);
    expect((missing as ActionError).status).toBe(404);
  });
});

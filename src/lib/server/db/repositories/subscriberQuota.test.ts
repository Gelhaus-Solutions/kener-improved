import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Knex from "knex";
import type { Knex as KnexType } from "knex";
import { SubscriptionSystemRepository } from "./subscriptionSystem.js";
import { runWithOrg } from "../orgContext";

// The repository methods that count, remember and search. They run inside an
// organisation because the unique keys that make them safe include `org_id`.

function inOrg<T extends object>(repository: T, orgId: number): T {
  return new Proxy(repository, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (...args: any[]) => runWithOrg(orgId, async () => value.apply(target, args));
    },
  });
}

describe("subscriber quota, suppression, search", () => {
  let db: KnexType;
  let repo: SubscriptionSystemRepository;
  let other: SubscriptionSystemRepository;

  beforeEach(async () => {
    db = Knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });

    await db.schema.createTable("subscriber_users", (t) => {
      t.increments("id").primary();
      t.string("email");
      t.string("status");
      t.integer("org_id");
      t.timestamp("created_at");
      t.timestamp("updated_at");
    });
    await db.schema.createTable("subscriber_methods", (t) => {
      t.increments("id").primary();
      t.integer("subscriber_user_id");
      t.string("method_type");
      t.string("method_value");
      t.string("status");
      t.integer("org_id");
      t.timestamp("confirmed_at");
      t.string("source");
      t.string("lawful_basis");
      t.string("added_by");
      t.integer("bounce_count").defaultTo(0);
      t.timestamp("bounced_at");
      t.string("bounce_reason");
      t.integer("consecutive_failures").defaultTo(0);
      t.timestamp("created_at");
      t.timestamp("updated_at");
    });
    await db.schema.createTable("subscriber_usage", (t) => {
      t.increments("id").primary();
      t.integer("org_id").notNullable();
      t.string("period", 16).notNullable();
      t.string("subject", 80).notNullable();
      t.integer("used").notNullable().defaultTo(0);
      t.timestamp("updated_at");
      t.unique(["org_id", "period", "subject"]);
    });
    await db.schema.createTable("subscriber_suppressions", (t) => {
      t.increments("id").primary();
      t.integer("org_id").notNullable();
      t.string("kind", 10).notNullable();
      t.string("identifier_hash", 64).notNullable();
      t.string("reason", 20).notNullable();
      t.timestamp("created_at");
      t.unique(["org_id", "kind", "identifier_hash"]);
    });

    repo = inOrg(new SubscriptionSystemRepository(db), 1);
    other = inOrg(new SubscriptionSystemRepository(db), 2);
  });

  afterEach(async () => {
    await db.destroy();
  });

  describe("reserveQuota", () => {
    it("is closed when the limit is zero, negative or unset", async () => {
      expect(await repo.reserveQuota("2026-12", "org", 0)).toBe(false);
      expect(await repo.reserveQuota("2026-12", "org", -5)).toBe(false);
      expect(await repo.reserveQuota("2026-12", "org", Number.NaN)).toBe(false);
      expect(await repo.getUsage("2026-12", "org")).toBe(0);
    });

    it("hands out exactly the limit and then refuses", async () => {
      expect(await repo.reserveQuota("2026-12", "org", 2)).toBe(true);
      expect(await repo.reserveQuota("2026-12", "org", 2)).toBe(true);
      expect(await repo.reserveQuota("2026-12", "org", 2)).toBe(false);
      expect(await repo.getUsage("2026-12", "org")).toBe(2);
    });

    it("lets two racing reservations take only the one unit left", async () => {
      const results = await Promise.all([
        repo.reserveQuota("2026-12", "org", 1),
        repo.reserveQuota("2026-12", "org", 1),
        repo.reserveQuota("2026-12", "org", 1),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await repo.getUsage("2026-12", "org")).toBe(1);
    });

    it("counts per period and per subject", async () => {
      await repo.reserveQuota("2026-12", "org", 1);
      expect(await repo.reserveQuota("2027-01", "org", 1)).toBe(true);
      expect(await repo.reserveQuota("2026-12", "number:abc", 1)).toBe(true);
    });

    it("keeps one organisation's count out of another's", async () => {
      await repo.reserveQuota("2026-12", "org", 1);
      expect(await other.reserveQuota("2026-12", "org", 1)).toBe(true);
      expect(await other.getUsage("2026-12", "org")).toBe(1);
      expect(await db("subscriber_usage")).toHaveLength(2);
    });

    it("gives a unit back and never goes below zero", async () => {
      await repo.reserveQuota("2026-12", "org", 1);
      await repo.releaseQuota("2026-12", "org");
      expect(await repo.getUsage("2026-12", "org")).toBe(0);
      await repo.releaseQuota("2026-12", "org");
      expect(await repo.getUsage("2026-12", "org")).toBe(0);
      expect(await repo.reserveQuota("2026-12", "org", 1)).toBe(true);
    });
  });

  describe("suppression", () => {
    it("remembers, repeats harmlessly and forgets", async () => {
      expect(await repo.isSuppressed("email", "h1")).toBe(false);
      await repo.addSuppression("email", "h1", "unsubscribed");
      await repo.addSuppression("email", "h1", "unsubscribed");
      expect(await repo.isSuppressed("email", "h1")).toBe(true);
      expect(await db("subscriber_suppressions")).toHaveLength(1);
      expect(await repo.removeSuppression("email", "h1")).toBe(1);
      expect(await repo.isSuppressed("email", "h1")).toBe(false);
      expect(await repo.removeSuppression("email", "h1")).toBe(0);
    });

    it("separates kinds and organisations", async () => {
      await repo.addSuppression("email", "h1", "unsubscribed");
      expect(await repo.isSuppressed("sms", "h1")).toBe(false);
      expect(await other.isSuppressed("email", "h1")).toBe(false);
    });
  });

  describe("getStalePendingMethodIds", () => {
    it("finds old invitations and old phone numbers, and nothing else", async () => {
      const now = new Date("2026-12-06T12:00:00Z");
      const old = new Date("2026-10-01T00:00:00Z");
      const fresh = new Date("2026-12-05T23:00:00Z");
      const hourAgo = new Date("2026-12-06T11:00:00Z");
      const twoDaysAgo = new Date("2026-12-04T12:00:00Z");
      await db("subscriber_methods").insert([
        { id: 1, method_type: "email", status: "PENDING", source: "admin", created_at: old, org_id: 1 },
        { id: 2, method_type: "email", status: "PENDING", source: "import", created_at: old, org_id: 1 },
        { id: 3, method_type: "email", status: "PENDING", source: "admin", created_at: fresh, org_id: 1 },
        // a person's own double opt-in has its own short expiry and is not touched here
        { id: 4, method_type: "email", status: "PENDING", source: "self", created_at: old, org_id: 1 },
        { id: 5, method_type: "email", status: "ACTIVE", source: "admin", created_at: old, org_id: 1 },
        { id: 6, method_type: "sms", status: "PENDING", source: "self", created_at: twoDaysAgo, org_id: 1 },
        { id: 7, method_type: "sms", status: "PENDING", source: "self", created_at: hourAgo, org_id: 1 },
        { id: 8, method_type: "email", status: "PENDING", source: "admin", created_at: old, org_id: 2 },
      ]);
      const day = 24 * 60 * 60 * 1000;
      const ids = await repo.getStalePendingMethodIds(
        new Date(now.getTime() - 30 * day),
        new Date(now.getTime() - day),
      );
      expect(ids.sort()).toEqual([1, 2, 6]);
    });
  });

  describe("recordMethodDeliveryOutcome and suspendMethod", () => {
    beforeEach(async () => {
      await db("subscriber_methods").insert({ id: 1, method_type: "webhook", status: "ACTIVE", org_id: 1 });
    });

    it("counts a run of failures and resets it on a success", async () => {
      expect(await repo.recordMethodDeliveryOutcome(1, false)).toBe(1);
      expect(await repo.recordMethodDeliveryOutcome(1, false)).toBe(2);
      expect(await repo.recordMethodDeliveryOutcome(1, true)).toBe(0);
      expect(await repo.recordMethodDeliveryOutcome(1, false)).toBe(1);
    });

    it("suspends an active method with the reason, and only an active one", async () => {
      expect(await repo.suspendMethod(1, "gone")).toBe(1);
      const row = await db("subscriber_methods").where("id", 1).first();
      expect(row.status).toBe("SUSPENDED");
      expect(row.bounce_reason).toBe("gone");
      expect(await repo.suspendMethod(1, "again")).toBe(0);
    });
  });

  describe("searchSubscriberMethods", () => {
    beforeEach(async () => {
      await db("subscriber_users").insert([
        { id: 1, email: "ada@example.com", status: "ACTIVE", org_id: 1 },
        { id: 2, email: "100%_sure@example.com", status: "ACTIVE", org_id: 1 },
        { id: 3, email: "carol@example.com", status: "ACTIVE", org_id: 1 },
        { id: 4, email: "ada@other.com", status: "ACTIVE", org_id: 2 },
      ]);
      await db("subscriber_methods").insert([
        {
          id: 10,
          subscriber_user_id: 1,
          method_type: "email",
          method_value: "ada@example.com",
          status: "ACTIVE",
          source: "self",
          org_id: 1,
          created_at: new Date("2026-12-01"),
        },
        {
          id: 11,
          subscriber_user_id: 1,
          method_type: "webhook",
          method_value: "https://hooks.example/ada",
          status: "SUSPENDED",
          source: "self",
          org_id: 1,
          created_at: new Date("2026-12-02"),
        },
        {
          id: 20,
          subscriber_user_id: 2,
          method_type: "email",
          method_value: "100%_sure@example.com",
          status: "PENDING",
          source: "import",
          org_id: 1,
          created_at: new Date("2026-12-03"),
        },
        {
          id: 30,
          subscriber_user_id: 3,
          method_type: "email",
          method_value: "carol@example.com",
          status: "BOUNCED",
          source: "admin",
          org_id: 1,
          created_at: new Date("2026-12-04"),
        },
        {
          id: 40,
          subscriber_user_id: 4,
          method_type: "email",
          method_value: "ada@other.com",
          status: "ACTIVE",
          source: "self",
          org_id: 2,
          created_at: new Date("2026-12-05"),
        },
      ]);
    });

    const ids = (r: { rows: Array<Record<string, unknown>> }) => r.rows.map((x) => x.method_id);

    it("lists everything of this organisation, newest first, with the total", async () => {
      const r = await repo.searchSubscriberMethods({ page: 1, limit: 10 });
      expect(ids(r)).toEqual([30, 20, 11, 10]);
      expect(r.total).toBe(4);
    });

    it("pages", async () => {
      const r = await repo.searchSubscriberMethods({ page: 2, limit: 2 });
      expect(ids(r)).toEqual([11, 10]);
      expect(r.total).toBe(4);
    });

    it("filters by channel, status and source", async () => {
      expect(ids(await repo.searchSubscriberMethods({ page: 1, limit: 10, method_type: "webhook" }))).toEqual([11]);
      expect(ids(await repo.searchSubscriberMethods({ page: 1, limit: 10, status: "BOUNCED" }))).toEqual([30]);
      expect(ids(await repo.searchSubscriberMethods({ page: 1, limit: 10, source: "import" }))).toEqual([20]);
    });

    it("searches case-insensitively in the address and the channel value", async () => {
      expect(ids(await repo.searchSubscriberMethods({ page: 1, limit: 10, search: "ADA" }))).toEqual([11, 10]);
      expect(ids(await repo.searchSubscriberMethods({ page: 1, limit: 10, search: "hooks.example" }))).toEqual([11]);
    });

    it("reads % and _ in the search as characters, not wildcards", async () => {
      expect(ids(await repo.searchSubscriberMethods({ page: 1, limit: 10, search: "%" }))).toEqual([20]);
      expect(ids(await repo.searchSubscriberMethods({ page: 1, limit: 10, search: "_s" }))).toEqual([20]);
      expect(ids(await repo.searchSubscriberMethods({ page: 1, limit: 10, search: "a_a" }))).toEqual([]);
    });

    it("never shows another organisation's rows", async () => {
      const r = await other.searchSubscriberMethods({ page: 1, limit: 10 });
      expect(ids(r)).toEqual([40]);
    });
  });
});

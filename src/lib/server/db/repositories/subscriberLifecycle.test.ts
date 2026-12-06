import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Knex from "knex";
import type { Knex as KnexType } from "knex";
import { SubscriptionSystemRepository } from "./subscriptionSystem.js";
import { unscoped } from "./testSupport";

// E3's guarantees, which are the ones a regulator or a customer would ask about:
// a deleted subscriber leaves nothing that names them, and the delivery history
// that proves what was sent stays countable.

describe("subscriber lifecycle", () => {
  let db: KnexType;
  let repo: SubscriptionSystemRepository;

  beforeEach(async () => {
    db = Knex({ client: "better-sqlite3", connection: { filename: ":memory:" }, useNullAsDefault: true });

    await db.schema.createTable("subscriber_users", (t) => {
      t.increments("id").primary();
      t.string("email");
      t.string("status");
      t.string("org_id");
      t.timestamp("created_at");
      t.timestamp("updated_at");
    });
    await db.schema.createTable("subscriber_methods", (t) => {
      t.increments("id").primary();
      t.integer("subscriber_user_id");
      t.string("method_type");
      t.string("method_value");
      t.string("status");
      t.string("org_id");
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
    await db.schema.createTable("user_subscriptions_v2", (t) => {
      t.increments("id").primary();
      t.integer("subscriber_user_id");
      t.integer("subscriber_method_id");
      t.string("event_type");
      t.string("status");
    });
    await db.schema.createTable("subscriber_subscriptions", (t) => {
      t.increments("id").primary();
      t.integer("subscriber_user_id");
      t.integer("subscriber_method_id");
      t.string("scope_type");
      t.string("scope_id");
      t.string("event_class");
      t.string("status");
    });
    await db.schema.createTable("event_deliveries", (t) => {
      t.increments("id").primary();
      t.string("event_id");
      t.string("consumer");
      t.string("target_type");
      t.string("target_id");
      t.string("status");
      t.integer("attempts");
      t.integer("created_at");
      t.integer("last_attempt_at");
      t.integer("response_code");
      t.text("error");
      t.text("response_body");
      t.text("request_headers");
      t.text("request_body");
    });

    await db("subscriber_users").insert([
      { id: 1, email: "ada@example.com", status: "ACTIVE" },
      { id: 2, email: "bob@example.com", status: "ACTIVE" },
    ]);
    await db("subscriber_methods").insert([
      { id: 10, subscriber_user_id: 1, method_type: "email", method_value: "ada@example.com", status: "ACTIVE" },
      {
        id: 11,
        subscriber_user_id: 1,
        method_type: "webhook",
        method_value: "https://hooks.example/ada",
        status: "ACTIVE",
      },
      { id: 20, subscriber_user_id: 2, method_type: "email", method_value: "bob@example.com", status: "ACTIVE" },
    ]);
    await db("subscriber_subscriptions").insert([
      {
        subscriber_user_id: 1,
        subscriber_method_id: 10,
        scope_type: "ALL",
        scope_id: "",
        event_class: "incidents",
        status: "ACTIVE",
      },
      // The narrowed row that the old delete left behind on SQLite.
      {
        subscriber_user_id: 1,
        subscriber_method_id: 10,
        scope_type: "COMPONENT",
        scope_id: "api",
        event_class: "incidents",
        status: "ACTIVE",
      },
      {
        subscriber_user_id: 2,
        subscriber_method_id: 20,
        scope_type: "ALL",
        scope_id: "",
        event_class: "incidents",
        status: "ACTIVE",
      },
    ]);
    await db("user_subscriptions_v2").insert([
      { subscriber_user_id: 1, subscriber_method_id: 10, event_type: "incidents", status: "ACTIVE" },
      { subscriber_user_id: 2, subscriber_method_id: 20, event_type: "incidents", status: "ACTIVE" },
    ]);
    await db("event_deliveries").insert([
      {
        event_id: "E1",
        consumer: "subscribers",
        target_type: "subscriber_method",
        target_id: "10",
        status: "DEAD",
        attempts: 5,
        error: "550 5.1.1 <ADA@example.com>: user unknown",
        response_body: null,
        request_headers: JSON.stringify({ to: "ada@example.com" }),
        request_body: JSON.stringify({ toEmails: ["ada@example.com"], variables: { update_text: "hello" } }),
      },
      {
        event_id: "E1",
        consumer: "subscribers",
        target_type: "subscriber_method",
        target_id: "20",
        status: "DELIVERED",
        attempts: 1,
        error: null,
        response_body: null,
        request_headers: JSON.stringify({ to: "bob@example.com" }),
        request_body: "{}",
      },
    ]);

    repo = unscoped(new SubscriptionSystemRepository(db));
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("deletes every subscription of a method, including the narrowed ones", async () => {
    await repo.eraseSubscriberMethods([10, 11]);
    expect(await db("subscriber_subscriptions").where("subscriber_method_id", 10)).toHaveLength(0);
    expect(await db("user_subscriptions_v2").where("subscriber_method_id", 10)).toHaveLength(0);
    expect(await db("subscriber_methods").whereIn("id", [10, 11])).toHaveLength(0);
  });

  it("leaves other subscribers alone", async () => {
    await repo.eraseSubscriberMethods([10, 11]);
    expect(await db("subscriber_methods").where("id", 20)).toHaveLength(1);
    expect(await db("subscriber_subscriptions").where("subscriber_method_id", 20)).toHaveLength(1);
  });

  it("anonymises the delivery rows rather than removing them", async () => {
    const count = await repo.anonymiseSubscriberDeliveries([10], ["ada@example.com"]);
    expect(count).toBe(1);
    const row = await db("event_deliveries").where("target_id", "10").first();
    expect(row.status).toBe("DEAD");
    expect(row.attempts).toBe(5);
    expect(row.event_id).toBe("E1");
    expect(row.request_headers).toBeNull();
    expect(row.request_body).toBeNull();
  });

  it("scrubs the address out of a stored error, whatever its case", async () => {
    await repo.anonymiseSubscriberDeliveries([10], ["ada@example.com"]);
    const row = await db("event_deliveries").where("target_id", "10").first();
    expect(row.error).toBe("550 5.1.1 <[deleted]>: user unknown");
  });

  it("does not touch another subscriber's deliveries", async () => {
    await repo.anonymiseSubscriberDeliveries([10], ["ada@example.com"]);
    const row = await db("event_deliveries").where("target_id", "20").first();
    expect(row.request_headers).toContain("bob@example.com");
  });

  it("matches an address with regex characters literally", async () => {
    await db("event_deliveries")
      .where("target_id", "20")
      .update({ error: "bob+x@example.com bounced; bobXx@example.com ok" });
    await repo.anonymiseSubscriberDeliveries([20], ["bob+x@example.com"]);
    const row = await db("event_deliveries").where("target_id", "20").first();
    expect(row.error).toBe("[deleted] bounced; bobXx@example.com ok");
  });

  it("counts soft bounces in one step and resets them on a good delivery", async () => {
    expect(await repo.incrementMethodBounce(10, "mailbox full")).toBe(1);
    expect(await repo.incrementMethodBounce(10, "mailbox full")).toBe(2);
    expect(await repo.resetMethodBounce(10)).toBe(1);
    expect((await db("subscriber_methods").where("id", 10).first()).bounce_count).toBe(0);
    expect(await repo.resetMethodBounce(10)).toBe(0);
  });

  it("takes a bounced method out of delivery and brings it back on re-confirmation", async () => {
    await repo.markMethodBounced(10, "550 user unknown");
    let row = await db("subscriber_methods").where("id", 10).first();
    expect(row.status).toBe("BOUNCED");
    expect(row.bounced_at).not.toBeNull();

    await repo.reactivateMethod(10);
    row = await db("subscriber_methods").where("id", 10).first();
    expect(row.status).toBe("ACTIVE");
    expect(row.bounced_at).toBeNull();
    expect(row.bounce_reason).toBeNull();
    expect(row.confirmed_at).not.toBeNull();
  });

  it("does not deliver to a bounced method", async () => {
    await repo.markMethodBounced(10, "x");
    const rows = await repo.getRecipientsForScopedEvent({
      event_class: "incidents",
      component_tags: [],
      page_ids: [],
      acceptable_min_severities: null,
      is_global: true,
    });
    expect(rows.map((r) => r.subscriber_method_id)).toEqual([20]);
  });

  it("exports what is held about an address, without secrets and without other people", async () => {
    const held = await repo.getSubscriberExportRows("ADA@example.com");
    expect(held.subscribers.map((s) => s.id)).toEqual([1]);
    expect(held.subscriberMethods.map((m) => m.id)).toEqual([10, 11]);
    expect(held.subscriptions).toHaveLength(2);
    expect(held.deliveries.map((d) => d.target_id)).toEqual(["10"]);
    expect(JSON.stringify(held)).not.toContain("bob@example.com");
    expect(held.subscriberMethods[0]).not.toHaveProperty("secret_encrypted");
    expect(held.deliveries[0]).not.toHaveProperty("request_body");
  });

  it("finds the methods holding a value, for one channel only, ignoring surrounding spaces", async () => {
    expect((await repo.getSubscriberMethodsByValue("email", "  ada@example.com ")).map((m) => m.id)).toEqual([10]);
    expect(await repo.getSubscriberMethodsByValue("webhook", "ada@example.com")).toEqual([]);
    expect(await repo.getSubscriberMethodsByValue("email", "nobody@example.com")).toEqual([]);
  });

  it("lists the classes a method is actively subscribed to, and only that method's", async () => {
    await db("subscriber_subscriptions").insert([
      {
        subscriber_user_id: 1,
        subscriber_method_id: 10,
        scope_type: "ALL",
        scope_id: "",
        event_class: "maintenances",
        status: "ACTIVE",
      },
      {
        subscriber_user_id: 2,
        subscriber_method_id: 20,
        scope_type: "ALL",
        scope_id: "",
        event_class: "maintenances",
        status: "INACTIVE",
      },
    ]);
    const classes = await repo.getActiveClassesForMethods([10, 20, 99]);
    expect([...(classes.get(10) ?? [])].sort()).toEqual(["incidents", "maintenances"]);
    expect([...(classes.get(20) ?? [])]).toEqual(["incidents"]);
    expect(classes.has(99)).toBe(false);
  });

  it("answers an empty map for no methods without querying", async () => {
    expect((await repo.getActiveClassesForMethods([])).size).toBe(0);
  });
});

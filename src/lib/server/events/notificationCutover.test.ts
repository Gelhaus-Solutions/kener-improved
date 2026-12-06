import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxEvent } from "./types.js";

// After the old senders were deleted, the `subscribers` and `triggers` consumers
// are the only way a subscriber email or an alert notification goes out. These
// tests hold them to that: whatever `site_data.eventBusConsumers` says, the relay
// still owes a delivery, and the delivery reaches the send primitive.

const stored: Record<string, string> = {};
const insertEventDeliveries = vi.fn();
const dispatchTrigger = vi.fn();
const emailPush = vi.fn();

vi.mock("../db/db.js", () => ({
  default: {
    insertEventDeliveries: (...args: unknown[]) => insertEventDeliveries(...args),
    getEventDeliveriesByEventId: async () => [],
    getIncidentById: async (id: number) => ({ id, title: "Checkout is slow", is_global: "YES", severity: "NONE" }),
    getIncidentMonitorsByIncidentID: async () => [],
    getMonitorsByIncidentId: async () => [],
    getSubscriberMethodById: async (id: number) => ({ id, method_value: "reader@example.com" }),
    getTriggersByIDs: async (ids: number[]) => [
      { id: ids[0], name: "Pager", trigger_type: "webhook", trigger_meta: JSON.stringify({ url: "https://x" }) },
    ],
    getMonitorAlertV2ById: async (id: number) => ({
      id,
      alert_status: "TRIGGERED",
      incident_id: null,
      created_at: "2026-12-01 10:00:00",
    }),
    getMonitorAlertConfigById: async (id: number) => ({
      id,
      monitor_tag: "api",
      alert_for: "STATUS",
      alert_value: "DOWN",
      severity: "CRITICAL",
      failure_threshold: 3,
      success_threshold: 1,
    }),
  },
}));
vi.mock("./consumerModes.js", () => ({
  // The operator's stored value, with no regard for the consumer's own default.
  consumerMode: async (name: string, declared: string) => stored[name] ?? declared,
}));
vi.mock("../controllers/siteDataController.js", () => ({
  GetAllSiteData: async () => ({
    siteURL: "https://status.example.com",
    siteName: "Status",
    logo: "",
    colors: { UP: "", DOWN: "", DEGRADED: "", MAINTENANCE: "" },
  }),
}));
vi.mock("../controllers/generalTemplateController.js", () => ({
  GetGeneralEmailTemplateById: async () => ({ template_html_body: "", template_subject: "", template_text_body: "" }),
}));
vi.mock("../controllers/userSubscriptionsController.js", () => ({
  ResolveRecipients: async () => [{ subscriber_method_id: 5, email: "reader@example.com" }],
}));
vi.mock("../controllers/monitorAlertConfigController.js", () => ({
  GetTriggersByMonitorAlertConfigId: async () => [{ id: 7 }],
}));
vi.mock("../queues/emailQueue.js", () => ({ default: { push: (...args: unknown[]) => emailPush(...args) } }));
vi.mock("../notification/dispatchTrigger.js", () => ({
  dispatchTrigger: (...args: unknown[]) => dispatchTrigger(...args),
}));

const { registerConsumer, clearConsumers, effectiveMode } = await import("./consumers.js");
const { deliveriesFor } = await import("./relay.js");
const { default: subscribersConsumer } = await import("./consumers/subscribers.js");
const { default: triggersConsumer } = await import("./consumers/triggers.js");

const event = (type: string, aggregate_id: string, payload: Record<string, unknown>): OutboxEvent =>
  ({
    id: 1,
    event_id: "01EVENT",
    org_id: 1,
    type,
    aggregate_type: null,
    aggregate_id,
    occurred_at: 1_767_225_600,
    payload: JSON.stringify(payload),
    suppress: false,
  }) as unknown as OutboxEvent;

const comment = event("incident.comment_added", "12", {
  incident_id: 12,
  comment_id: 99,
  state: "INVESTIGATING",
  comment: "Looking into it",
});
const alert = event("monitor.alert_triggered", "4", { alert_id: 4, config_id: 3, monitor_tag: "api" });

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(stored)) delete stored[key];
  clearConsumers();
  registerConsumer(subscribersConsumer);
  registerConsumer(triggersConsumer);
});

describe("the consumers that replaced the old senders", () => {
  it.each(["off", "legacy", "shadow", "live"])("run live whatever the stored mode is (%s)", async (mode) => {
    stored.subscribers = mode;
    stored.triggers = mode;

    expect(await effectiveMode(subscribersConsumer)).toBe("live");
    expect(await effectiveMode(triggersConsumer)).toBe("live");
  });

  it.each(["off", "legacy", "shadow"])(
    "still owe a delivery for an incident comment and an alert when the stored mode is %s",
    async (mode) => {
      stored.subscribers = mode;
      stored.triggers = mode;

      const mail = await deliveriesFor(comment, 1_767_225_700);
      const page = await deliveriesFor(alert, 1_767_225_700);

      expect(mail).toMatchObject([
        { consumer: "subscribers", target_type: "subscriber_method", target_id: "5", status: "PENDING" },
      ]);
      expect(page).toMatchObject([{ consumer: "triggers", target_type: "trigger", target_id: "7", status: "PENDING" }]);
    },
  );

  it("owe nothing for a suppressed event", async () => {
    expect(await deliveriesFor({ ...comment, suppress: true }, 1_767_225_700)).toEqual([]);
    expect(await deliveriesFor({ ...alert, suppress: true }, 1_767_225_700)).toEqual([]);
  });
});

describe("a notification reaches the send primitive", () => {
  it("mails the subscriber through emailQueue", async () => {
    const result = await subscribersConsumer.deliver(comment, { target_type: "subscriber_method", target_id: "5" });

    expect(result.ok, String(result.error)).toBe(true);
    expect(emailPush).toHaveBeenCalledOnce();
    expect(emailPush.mock.calls[0][0]).toMatchObject({
      toEmails: ["reader@example.com"],
      variables: { event_type: "incidents", update_id: "99", update_state: "INVESTIGATING" },
    });
  });

  it("sends the alert through dispatchTrigger, with the alert's variables", async () => {
    dispatchTrigger.mockResolvedValue({ ok: true, error: null, request_headers: null, duration_ms: 12 });

    const result = await triggersConsumer.deliver(alert, { target_type: "trigger", target_id: "7" });

    expect(result.ok, String(result.error)).toBe(true);
    expect(dispatchTrigger).toHaveBeenCalledOnce();
    const [trigger, variables] = dispatchTrigger.mock.calls[0];
    expect(trigger).toMatchObject({ id: 7, trigger_type: "webhook" });
    expect(variables).toMatchObject({ alert_id: 4, alert_for: "STATUS", alert_value: "DOWN", alert_name: "api" });
  });

  it("reports a failed trigger on the delivery instead of swallowing it", async () => {
    dispatchTrigger.mockResolvedValue({
      ok: false,
      error: "HTTP 404",
      request_headers: null,
      duration_ms: 5,
      unsupported: false,
      skipped: false,
      refused: false,
    });

    const result = await triggersConsumer.deliver(alert, { target_type: "trigger", target_id: "7" });

    expect(result).toMatchObject({ ok: false, error: "HTTP 404", permanent: false });
  });

  it("sends nothing for an event type it does not notify on", async () => {
    expect(await subscribersConsumer.targets(event("incident.updated", "12", { incident_id: 12 }))).toEqual([]);
    expect(await triggersConsumer.targets(event("incident.created", "12", { incident_id: 12 }))).toEqual([]);
  });
});

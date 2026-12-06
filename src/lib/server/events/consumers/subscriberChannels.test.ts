import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxEvent } from "../types.js";

const methods = new Map<number, Record<string, unknown>>();
let failureRun = 0;
const dbMock = {
  getSubscriberMethodById: vi.fn(async (id: number) => methods.get(id)),
  recordMethodDeliveryOutcome: vi.fn(async (_id: number, ok: boolean) => (ok ? 0 : failureRun)),
  suspendMethod: vi.fn(async () => 1),
};
vi.mock("../../db/db.js", () => ({ default: dbMock }));
vi.mock("../../controllers/siteDataController.js", () => ({
  GetAllSiteData: async () => ({ siteURL: "https://status.example", siteName: "Acme", logo: "", colors: {} }),
}));
const render = vi.fn();
vi.mock("./subscribers.js", () => ({
  renderVariables: (...a: unknown[]) => render(...a),
  isNotifiable: async () => true,
  recipientQueryFor: async () => ({ event_class: "incidents", component_tags: [], is_global: true }),
}));
const resolve = vi.fn();
vi.mock("../../controllers/userSubscriptionsController.js", () => ({
  ResolveRecipients: (...a: unknown[]) => resolve(...a),
}));
const post = vi.fn();
vi.mock("../../notification/subscriber_webhook.js", async (original) => ({
  ...(await original<typeof import("../../notification/subscriber_webhook.js")>()),
  postToSubscriber: (...a: unknown[]) => post(...a),
}));
const sendSms = vi.fn();
vi.mock("../../subscribers/sms.js", async (original) => ({
  ...(await original<typeof import("../../subscribers/sms.js")>()),
  SendSms: (...a: unknown[]) => sendSms(...a),
}));

const { subscriberWebhookConsumer } = await import("./subscriberWebhook.js");
const { subscriberSmsConsumer } = await import("./subscriberSms.js");
const { sealSubscriberSecret } = await import("../../notification/subscriber_webhook.js");
const { registerSmsProvider, clearSmsProvider } = await import("../../notification/sms/provider.js");
const { AUTO_DISABLE_AFTER_FAILURES } = await import("../../notification/webhook_delivery.js");

const event = { event_id: "01E", type: "incident.comment_added", occurred_at: 5 } as unknown as OutboxEvent;
const target = { target_type: "subscriber_method", target_id: "20" };
const variables = {
  title: "API degraded",
  update_subject: "[#4:INVESTIGATING] API degraded",
  update_text: "<p>Looking.</p>",
  cta_url: "https://status.example/incidents/4",
  event_type: "incidents",
};
const okPost = {
  ok: true,
  status: 200,
  body: "",
  error: null,
  permanent: false,
  gone: false,
  request_headers: {},
  request_body: "{}",
  duration_ms: 3,
};

beforeEach(() => {
  methods.clear();
  vi.clearAllMocks();
  failureRun = 0;
  render.mockResolvedValue(variables);
  methods.set(20, {
    id: 20,
    method_type: "webhook",
    method_value: "https://hooks.example/a",
    status: "ACTIVE",
    secret_encrypted: sealSubscriberSecret("whsub_s"),
  });
  post.mockResolvedValue(okPost);
});

describe("subscriber_webhook consumer", () => {
  it("is live and unordered, since there is no legacy path to rehearse against", () => {
    expect(subscriberWebhookConsumer).toMatchObject({ name: "subscriber_webhook", mode: "live", ordered: false });
  });

  it("targets only webhook methods", async () => {
    resolve.mockResolvedValue([{ subscriber_method_id: 20 }, { subscriber_method_id: 21 }]);
    const targets = await subscriberWebhookConsumer.targets(event);
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ method_type: "webhook" }));
    expect(targets).toEqual([
      { target_type: "subscriber_method", target_id: "20" },
      { target_type: "subscriber_method", target_id: "21" },
    ]);
  });

  it("posts the public body, signed with the method's own secret", async () => {
    const result = await subscriberWebhookConsumer.deliver(event, target);
    expect(result.ok).toBe(true);
    const sent = post.mock.calls[0][0] as { url: string; secret: string; body: string; subscriptionId: number };
    expect(sent.url).toBe("https://hooks.example/a");
    expect(sent.secret).toBe("whsub_s");
    expect(sent.subscriptionId).toBe(20);
    expect(JSON.parse(sent.body)).toMatchObject({ id: "01E", title: "API degraded", site: { name: "Acme" } });
  });

  it("does not post a rehearsal", async () => {
    const result = await subscriberWebhookConsumer.deliver(event, target, { dryRun: true });
    expect(result.ok).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it("fails permanently for a method that is gone or no longer ACTIVE", async () => {
    expect(await subscriberWebhookConsumer.deliver(event, { ...target, target_id: "99" })).toMatchObject({
      ok: false,
      permanent: true,
    });
    methods.get(20)!.status = "SUSPENDED";
    expect(await subscriberWebhookConsumer.deliver(event, target)).toMatchObject({ ok: false, permanent: true });
    expect(post).not.toHaveBeenCalled();
  });

  it("switches a webhook off the moment the receiver says 410", async () => {
    post.mockResolvedValue({
      ...okPost,
      ok: false,
      status: 410,
      gone: true,
      permanent: true,
      error: "Endpoint responded 410",
    });
    await subscriberWebhookConsumer.deliver(event, target);
    expect(dbMock.suspendMethod).toHaveBeenCalledWith(20, expect.stringContaining("410"));
  });

  it("switches it off after a long run of failures, and not before", async () => {
    post.mockResolvedValue({ ...okPost, ok: false, status: 500, error: "Endpoint responded 500" });
    failureRun = AUTO_DISABLE_AFTER_FAILURES - 1;
    await subscriberWebhookConsumer.deliver(event, target);
    expect(dbMock.suspendMethod).not.toHaveBeenCalled();
    failureRun = AUTO_DISABLE_AFTER_FAILURES;
    await subscriberWebhookConsumer.deliver(event, target);
    expect(dbMock.suspendMethod).toHaveBeenCalledTimes(1);
  });

  it("counts a success, which resets the run", async () => {
    await subscriberWebhookConsumer.deliver(event, target);
    expect(dbMock.recordMethodDeliveryOutcome).toHaveBeenCalledWith(20, true);
  });

  it("fails permanently, naming the fix, when the secret cannot be read", async () => {
    methods.get(20)!.secret_encrypted = "garbage";
    const result = await subscriberWebhookConsumer.deliver(event, target);
    expect(result).toMatchObject({ ok: false, permanent: true });
    expect(post).not.toHaveBeenCalled();
  });
});

describe("subscriber_sms consumer", () => {
  beforeEach(() => {
    methods.set(21, { id: 21, method_type: "sms", method_value: "+4915112345678", status: "ACTIVE" });
    sendSms.mockResolvedValue({ ok: true, messageId: "SM1" });
    registerSmsProvider({ name: "fake", send: async () => ({ ok: true }) });
  });

  it("resolves nobody while no provider is registered", async () => {
    clearSmsProvider();
    resolve.mockResolvedValue([{ subscriber_method_id: 21 }]);
    expect(await subscriberSmsConsumer.targets(event)).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("targets only sms methods when there is a provider", async () => {
    resolve.mockResolvedValue([{ subscriber_method_id: 21 }]);
    expect(await subscriberSmsConsumer.targets(event)).toEqual([{ target_type: "subscriber_method", target_id: "21" }]);
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ method_type: "sms" }));
  });

  it("sends the text and keeps the number off the delivery row", async () => {
    const result = await subscriberSmsConsumer.deliver(event, { ...target, target_id: "21" });
    expect(result.ok).toBe(true);
    expect(sendSms).toHaveBeenCalledWith("+4915112345678", expect.stringContaining("Reply STOP"), "01E-21");
    expect(JSON.stringify(result)).not.toContain("4915112345678");
    expect(result.request_headers?.to).toContain("*");
  });

  it("reports a capped message as a permanent failure with the reason", async () => {
    sendSms.mockResolvedValue({
      ok: false,
      error: "The text message allowance is used up",
      permanent: true,
      capped: true,
    });
    expect(await subscriberSmsConsumer.deliver(event, { ...target, target_id: "21" })).toMatchObject({
      ok: false,
      permanent: true,
      error: "The text message allowance is used up",
    });
  });

  it("suspends a number the provider says cannot receive", async () => {
    sendSms.mockResolvedValue({ ok: false, error: "unreachable", permanent: true, invalidNumber: true });
    await subscriberSmsConsumer.deliver(event, { ...target, target_id: "21" });
    expect(dbMock.suspendMethod).toHaveBeenCalledWith(21, expect.any(String));
  });

  it("does not send a rehearsal", async () => {
    await subscriberSmsConsumer.deliver(event, { ...target, target_id: "21" }, { dryRun: true });
    expect(sendSms).not.toHaveBeenCalled();
  });
});

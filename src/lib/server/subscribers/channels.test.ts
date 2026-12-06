import { beforeEach, describe, expect, it, vi } from "vitest";

const methods = new Map<number, Record<string, unknown>>();
let nextId = 50;
const quotas = new Map<string, number>();
const dbMock = {
  getSubscriberMethodsByUserId: vi.fn(async (userId: number) =>
    [...methods.values()].filter((m) => m.subscriber_user_id === userId),
  ),
  getSubscriberMethodById: vi.fn(async (id: number) => methods.get(id)),
  createSubscriberMethod: vi.fn(async (data: Record<string, unknown>) => {
    const row = { id: nextId++, ...data };
    methods.set(row.id as number, row);
    return row;
  }),
  updateSubscriberMethod: vi.fn(
    async (id: number, data: Record<string, unknown>) => void Object.assign(methods.get(id)!, data),
  ),
  reactivateMethod: vi.fn(async (id: number) => void Object.assign(methods.get(id)!, { status: "ACTIVE" })),
  upsertScopedSubscription: vi.fn(async () => undefined),
  reserveQuota: vi.fn(async (period: string, subject: string, limit: number) => {
    const key = `${period}|${subject}`;
    const used = quotas.get(key) ?? 0;
    if (used >= limit) return false;
    quotas.set(key, used + 1);
    return true;
  }),
};
vi.mock("../db/db.js", () => ({ default: dbMock }));

let settings: unknown;
vi.mock("../controllers/siteDataController.js", () => ({ GetSiteDataByKey: async () => settings }));
const verify = vi.fn();
vi.mock("../controllers/userSubscriptionsController.js", () => ({
  VerifySubscriberToken: (...a: unknown[]) => verify(...a),
}));
const challenge = vi.fn();
vi.mock("../notification/subscriber_webhook.js", async (original) => ({
  ...(await original<typeof import("../notification/subscriber_webhook.js")>()),
  challengeEndpoint: (...a: unknown[]) => challenge(...a),
}));
vi.mock("./sms.js", () => ({
  ConfirmSmsVerification: vi.fn(async () => ({ success: true })),
  StartSmsVerification: vi.fn(async () => ({ success: true, method_id: 70 })),
  SmsAvailable: vi.fn(async () => true),
  maskPhone: (p: string) => `masked:${p.slice(-2)}`,
}));
const eraseMethod = vi.fn(async () => ({ success: true }));
const eraseSubscriber = vi.fn(async () => ({ success: true }));
vi.mock("./erasure.js", () => ({
  EraseSubscriberMethod: (...a: unknown[]) => eraseMethod(...(a as [])),
  EraseSubscriber: (...a: unknown[]) => eraseSubscriber(...(a as [])),
  ExportSubscriberData: vi.fn(async () => [{ subscriber: { id: 1 } }]),
}));

const channels = await import("./channels.js");
const { openSubscriberSecret } = await import("../notification/subscriber_webhook.js");

const ada = { id: 1, email: "ada@example.com", status: "ACTIVE" };
const emailMethod = {
  id: 10,
  subscriber_user_id: 1,
  method_type: "email",
  method_value: "ada@example.com",
  status: "ACTIVE",
};
const enabled = { enable: true, methods: { emails: {}, webhooks: { enabled: true } } };

beforeEach(() => {
  methods.clear();
  quotas.clear();
  nextId = 50;
  methods.set(10, { ...emailMethod });
  vi.clearAllMocks();
  settings = enabled;
  verify.mockResolvedValue({ success: true, user: ada, method: emailMethod });
  challenge.mockResolvedValue({ ok: true, error: null });
});

describe("AddWebhook", () => {
  const add = (url = "https://93.184.216.34/a", classes = {}) => channels.AddWebhook("tok", url, classes);

  it("is refused while the operator has not enabled webhooks", async () => {
    settings = { enable: true, methods: { emails: {} } };
    expect(await add()).toEqual({ success: false, error: "Webhook subscriptions are not enabled" });
    expect(challenge).not.toHaveBeenCalled();
  });

  it("is refused for a bad token before anything is called", async () => {
    verify.mockResolvedValue({ success: false, error: "Invalid or expired token" });
    expect(await add()).toEqual({ success: false, error: "Invalid or expired token" });
    expect(challenge).not.toHaveBeenCalled();
  });

  it("creates nothing when the endpoint fails the handshake", async () => {
    challenge.mockResolvedValue({ ok: false, error: "The endpoint did not return the challenge" });
    const result = await add();
    expect(result).toEqual({ success: false, error: "The endpoint did not return the challenge" });
    expect(dbMock.createSubscriberMethod).not.toHaveBeenCalled();
  });

  it("refuses a URL the guard refuses, without calling it", async () => {
    const result = await add("https://127.0.0.1/hook");
    expect(result.success).toBe(false);
    expect(challenge).not.toHaveBeenCalled();
  });

  it("creates an ACTIVE, confirmed webhook with a sealed secret and returns the secret once", async () => {
    const result = await add();
    if (!result.success) throw new Error(result.error);
    const row = methods.get(result.method_id)!;
    expect(row).toMatchObject({ method_type: "webhook", status: "ACTIVE", subscriber_user_id: 1, source: "self" });
    expect(row.secret_encrypted).not.toContain(result.secret);
    expect(openSubscriberSecret(row.secret_encrypted as string)).toBe(result.secret);
    expect(challenge.mock.calls[0][1]).toBe(result.secret);
  });

  it("subscribes the new channel to both classes unless told otherwise", async () => {
    await add();
    expect(
      dbMock.upsertScopedSubscription.mock.calls.map((c) => (c[0] as { event_class: string }).event_class),
    ).toEqual(["incidents", "maintenances"]);
    dbMock.upsertScopedSubscription.mockClear();
    await add("https://93.184.216.34/b", { incidents: true, maintenances: false });
    expect(
      dbMock.upsertScopedSubscription.mock.calls.map((c) => (c[0] as { event_class: string }).event_class),
    ).toEqual(["incidents"]);
  });

  it("refuses the same URL twice and a fourth webhook", async () => {
    await add("https://93.184.216.34/a");
    expect((await add("https://93.184.216.34/a")).success).toBe(false);
    await add("https://93.184.216.34/b");
    await add("https://93.184.216.34/c");
    const fourth = await add("https://93.184.216.34/d");
    expect(fourth).toMatchObject({ success: false });
    expect((fourth as { error: string }).error).toContain("at most 3");
  });

  it("limits handshakes per hour, counting the ones that failed", async () => {
    challenge.mockResolvedValue({ ok: false, error: "no" });
    for (let i = 0; i < channels.MAX_HANDSHAKES_PER_HOUR; i++) await add(`https://93.184.216.34/${i}`);
    challenge.mockClear();
    const refused = await add("https://93.184.216.34/again");
    expect(refused).toMatchObject({ success: false, error: expect.stringContaining("Try again") });
    expect(challenge).not.toHaveBeenCalled();
  });
});

describe("owning a channel", () => {
  beforeEach(() => {
    methods.set(20, {
      id: 20,
      subscriber_user_id: 1,
      method_type: "webhook",
      method_value: "https://hooks.example/a",
      status: "SUSPENDED",
      secret_encrypted: "x",
    });
    methods.set(30, {
      id: 30,
      subscriber_user_id: 2,
      method_type: "webhook",
      method_value: "https://hooks.example/other",
      status: "ACTIVE",
    });
  });

  it("will not remove, rotate or resume somebody else's webhook", async () => {
    expect((await channels.RemoveChannel("tok", 30)).success).toBe(false);
    expect((await channels.RotateWebhookSecret("tok", 30)).success).toBe(false);
    expect((await channels.ResumeWebhook("tok", 30)).success).toBe(false);
    expect(eraseMethod).not.toHaveBeenCalled();
  });

  it("removes one of its own through the erasing path, so its delivery history is scrubbed", async () => {
    expect(await channels.RemoveChannel("tok", 20)).toEqual({ success: true });
    expect(eraseMethod).toHaveBeenCalledWith(20);
  });

  it("will not remove the email address the token belongs to", async () => {
    const result = await channels.RemoveChannel("tok", 10);
    expect(result.success).toBe(false);
    expect(eraseMethod).not.toHaveBeenCalled();
  });

  it("rotates a secret and returns the new one", async () => {
    const result = await channels.RotateWebhookSecret("tok", 20);
    if (!result.success) throw new Error(result.error);
    expect(openSubscriberSecret(methods.get(20)!.secret_encrypted as string)).toBe(result.secret);
  });
});

describe("ListChannels", () => {
  it("shows a webhook by origin and a number masked, never the secret parts", async () => {
    methods.set(20, {
      id: 20,
      subscriber_user_id: 1,
      method_type: "webhook",
      method_value: "https://hooks.example/path/SECRET",
      status: "ACTIVE",
      confirmed_at: null,
    });
    methods.set(21, {
      id: 21,
      subscriber_user_id: 1,
      method_type: "sms",
      method_value: "+4915112345678",
      status: "ACTIVE",
      confirmed_at: null,
    });
    const result = await channels.ListChannels("tok");
    const text = JSON.stringify(result);
    expect(text).toContain("https://hooks.example");
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("4915112345678");
  });
});

describe("data rights", () => {
  it("exports and deletes only for a valid token", async () => {
    expect((await channels.ExportMyData("tok")).success).toBe(true);
    expect((await channels.DeleteMyData("tok")).success).toBe(true);
    expect(eraseSubscriber).toHaveBeenCalledWith(1);

    verify.mockResolvedValue({ success: false, error: "Invalid or expired token" });
    expect((await channels.DeleteMyData("bad")).success).toBe(false);
    expect(eraseSubscriber).toHaveBeenCalledTimes(1);
  });
});

describe("phone numbers", () => {
  it("subscribes a confirmed number to what was chosen", async () => {
    methods.set(70, {
      id: 70,
      subscriber_user_id: 1,
      method_type: "sms",
      method_value: "+4915112345678",
      status: "ACTIVE",
    });
    expect(await channels.ConfirmSms("tok", 70, "123456", { incidents: true, maintenances: false })).toEqual({
      success: true,
    });
    expect(dbMock.upsertScopedSubscription).toHaveBeenCalledTimes(1);
  });
});

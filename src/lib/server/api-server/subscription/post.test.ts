import { afterEach, describe, expect, it, vi } from "vitest";

const { VerifyCaptchaToken, GetSiteDataByKey, SubscriberLogin, channels, UpdateSubscriberScope } = vi.hoisted(() => ({
  VerifyCaptchaToken: vi.fn(),
  GetSiteDataByKey: vi.fn(),
  SubscriberLogin: vi.fn(),
  UpdateSubscriberScope: vi.fn(),
  channels: {
    AddSms: vi.fn(),
    AddWebhook: vi.fn(),
    ConfirmSms: vi.fn(),
    DeleteMyData: vi.fn(),
    ExportMyData: vi.fn(),
    ListChannels: vi.fn(),
    RemoveChannel: vi.fn(),
    ResumeWebhook: vi.fn(),
    RotateWebhookSecret: vi.fn(),
  },
}));

vi.mock("$lib/server/controllers/captchaController", () => ({ VerifyCaptchaToken }));
vi.mock("$lib/server/controllers/siteDataController", () => ({ GetSiteDataByKey }));
vi.mock("$lib/server/controllers/userSubscriptionsController", () => ({
  SubscriberLogin,
  VerifySubscriberOTP: vi.fn(),
  VerifySubscriberToken: vi.fn(),
  UpdateSubscriberPreferences: vi.fn(),
  UpdateSubscriberScope,
}));
vi.mock("$lib/server/subscribers/channels", () => channels);
vi.mock("$lib/server/subscribers/sms", () => ({ SmsAvailable: async () => false }));
vi.mock("$lib/server/subscribers/unsubscribe", () => ({
  UnsubscribeByToken: async (t: string) =>
    t === "good" ? { success: true } : { success: false, error: "This unsubscribe link is not valid" },
}));

import post from "./post";

const enabledConfig = { enable: true, methods: { emails: { incidents: true, maintenances: false } } };

describe("POST /dashboard-apis/subscription — login action", () => {
  afterEach(() => {
    VerifyCaptchaToken.mockReset();
    GetSiteDataByKey.mockReset();
    SubscriberLogin.mockReset();
  });

  it("rejects and never calls SubscriberLogin when captcha verification fails", async () => {
    GetSiteDataByKey.mockResolvedValue(enabledConfig);
    VerifyCaptchaToken.mockResolvedValue({ success: false });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(
      post({ body: { action: "login", email: "a@b.com", captchaToken: "bad" } } as any),
    ).rejects.toMatchObject({ status: 400 });
    expect(SubscriberLogin).not.toHaveBeenCalled();
  });

  it("proceeds to SubscriberLogin when captcha verification passes", async () => {
    GetSiteDataByKey.mockResolvedValue(enabledConfig);
    VerifyCaptchaToken.mockResolvedValue({ success: true });
    SubscriberLogin.mockResolvedValue({ success: true });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const response = await post({ body: { action: "login", email: "a@b.com", captchaToken: "good" } } as any);

    expect(response.status).toBe(200);
    expect(VerifyCaptchaToken).toHaveBeenCalledWith("good");
    expect(SubscriberLogin).toHaveBeenCalledWith("a@b.com");
  });

  it("proceeds when no captchaToken is sent and no provider is configured (verify no-ops to success)", async () => {
    GetSiteDataByKey.mockResolvedValue(enabledConfig);
    VerifyCaptchaToken.mockResolvedValue({ success: true });
    SubscriberLogin.mockResolvedValue({ success: true });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const response = await post({ body: { action: "login", email: "a@b.com" } } as any);

    expect(response.status).toBe(200);
    expect(VerifyCaptchaToken).toHaveBeenCalledWith(undefined);
  });

  it("passes an explicit JSON null captchaToken through unchanged (not coerced to undefined)", async () => {
    GetSiteDataByKey.mockResolvedValue(enabledConfig);
    VerifyCaptchaToken.mockResolvedValue({ success: true });
    SubscriberLogin.mockResolvedValue({ success: true });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const response = await post({ body: { action: "login", email: "a@b.com", captchaToken: null } } as any);

    expect(response.status).toBe(200);
    expect(VerifyCaptchaToken).toHaveBeenCalledWith(null);
  });
});

describe("POST /dashboard-apis/subscription — channels and data rights", () => {
  afterEach(() => {
    GetSiteDataByKey.mockReset();
    for (const fn of Object.values(channels)) fn.mockReset();
    UpdateSubscriberScope.mockReset();
  });

  const call = (body: Record<string, unknown>) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    post({ body } as any);

  it("hands a webhook to AddWebhook with the token, the URL and the chosen classes", async () => {
    GetSiteDataByKey.mockResolvedValue(enabledConfig);
    channels.AddWebhook.mockResolvedValue({ success: true, method_id: 7, secret: "whsub_x" });

    const response = await call({
      action: "addWebhook",
      token: "t",
      url: "https://hooks.example/a",
      incidents: true,
      maintenances: false,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, method_id: 7, secret: "whsub_x" });
    expect(channels.AddWebhook).toHaveBeenCalledWith(
      "t",
      "https://hooks.example/a",
      expect.objectContaining({ incidents: true, maintenances: false }),
    );
  });

  it("answers a refused channel with a 400 and its reason", async () => {
    GetSiteDataByKey.mockResolvedValue(enabledConfig);
    channels.AddWebhook.mockResolvedValue({ success: false, error: "The endpoint did not return the challenge" });

    await expect(call({ action: "addWebhook", token: "t", url: "https://x.example" })).rejects.toMatchObject({
      status: 400,
      body: { message: "The endpoint did not return the challenge" },
    });
  });

  it("routes the phone number steps and the removal", async () => {
    GetSiteDataByKey.mockResolvedValue(enabledConfig);
    channels.AddSms.mockResolvedValue({ success: true, method_id: 3 });
    channels.ConfirmSms.mockResolvedValue({ success: true });
    channels.RemoveChannel.mockResolvedValue({ success: true });

    await call({ action: "addSms", token: "t", phone: "+4915112345678" });
    await call({ action: "confirmSms", token: "t", method_id: "3", code: "123456", incidents: true });
    await call({ action: "removeChannel", token: "t", method_id: 3 });

    expect(channels.AddSms).toHaveBeenCalledWith("t", "+4915112345678");
    expect(channels.ConfirmSms).toHaveBeenCalledWith("t", 3, "123456", expect.objectContaining({ incidents: true }));
    expect(channels.RemoveChannel).toHaveBeenCalledWith("t", 3);
  });

  it("exports and deletes the caller's data", async () => {
    GetSiteDataByKey.mockResolvedValue(enabledConfig);
    channels.ExportMyData.mockResolvedValue({ success: true, data: [] });
    channels.DeleteMyData.mockResolvedValue({ success: true });

    expect((await call({ action: "exportMyData", token: "t" })).status).toBe(200);
    expect((await call({ action: "deleteMyData", token: "t" })).status).toBe(200);
    expect(channels.ExportMyData).toHaveBeenCalledWith("t");
    expect(channels.DeleteMyData).toHaveBeenCalledWith("t");
  });

  it("lets a scope edit name a channel", async () => {
    GetSiteDataByKey.mockResolvedValue(enabledConfig);
    UpdateSubscriberScope.mockResolvedValue({ success: true });

    await call({ action: "updateScope", token: "t", event_class: "incidents", min_severity: "MAJOR", method_id: 9 });

    expect(UpdateSubscriberScope).toHaveBeenCalledWith(
      "t",
      expect.objectContaining({ method_id: 9, min_severity: "MAJOR" }),
    );
  });

  it("unsubscribes by the link's token, and answers 400 for a bad one", async () => {
    GetSiteDataByKey.mockResolvedValue(enabledConfig);
    expect((await call({ action: "unsubscribe", token: "good" })).status).toBe(200);
    await expect(call({ action: "unsubscribe", token: "bad" })).rejects.toMatchObject({ status: 400 });
  });

  it("refuses everything while subscriptions are switched off", async () => {
    GetSiteDataByKey.mockResolvedValue({ enable: false, methods: { emails: { incidents: true, maintenances: true } } });
    await expect(call({ action: "deleteMyData", token: "t" })).rejects.toMatchObject({ status: 400 });
    expect(channels.DeleteMyData).not.toHaveBeenCalled();
  });
});

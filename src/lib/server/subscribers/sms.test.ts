import { beforeEach, describe, expect, it, vi } from "vitest";

const quotas = new Map<string, number>();
const methods = new Map<number, Record<string, unknown>>();
let nextId = 100;

const dbMock = {
  reserveQuota: vi.fn(async (period: string, subject: string, limit: number) => {
    if (!(limit > 0)) return false;
    const key = `${period}|${subject}`;
    const used = quotas.get(key) ?? 0;
    if (used >= limit) return false;
    quotas.set(key, used + 1);
    return true;
  }),
  releaseQuota: vi.fn(async (period: string, subject: string) => {
    const key = `${period}|${subject}`;
    quotas.set(key, Math.max(0, (quotas.get(key) ?? 0) - 1));
  }),
  getSubscriberMethodsByUserId: vi.fn(async (userId: number) =>
    [...methods.values()].filter((m) => m.subscriber_user_id === userId),
  ),
  getSubscriberMethodsByValue: vi.fn(async (type: string, value: string) =>
    [...methods.values()].filter((m) => m.method_type === type && m.method_value === value),
  ),
  getSubscriberMethodById: vi.fn(async (id: number) => methods.get(id)),
  createSubscriberMethod: vi.fn(async (data: Record<string, unknown>) => {
    const row = { id: nextId++, meta: null, ...data };
    methods.set(row.id, row);
    return row;
  }),
  updateSubscriberMethod: vi.fn(async (id: number, data: Record<string, unknown>) => {
    Object.assign(methods.get(id)!, data);
    return 1;
  }),
};
vi.mock("../db/db.js", () => ({ default: dbMock }));

let config: unknown;
vi.mock("../controllers/siteDataController.js", () => ({ GetSiteDataByKey: async () => config }));
const erased = vi.fn();
vi.mock("./erasure.js", () => ({ EraseSubscriberMethod: (...a: unknown[]) => erased(...a) }));
const suppressed = vi.fn();
vi.mock("./suppression.js", () => ({ Suppress: (...a: unknown[]) => suppressed(...a) }));

const { clearSmsProvider, registerSmsProvider } = await import("../notification/sms/provider.js");
const sms = await import("./sms.js");

const sent: Array<{ to: string; body: string }> = [];
let providerResult: { ok: boolean; error?: string } = { ok: true };
const enable = (extra: Record<string, unknown> = {}) => {
  config = { enable: true, methods: { emails: {}, sms: { enabled: true, monthly_message_cap: 100, ...extra } } };
};

beforeEach(() => {
  quotas.clear();
  methods.clear();
  sent.length = 0;
  nextId = 100;
  providerResult = { ok: true };
  vi.clearAllMocks();
  clearSmsProvider();
  registerSmsProvider({
    name: "fake",
    send: async (m) => {
      if (providerResult.ok) sent.push({ to: m.to, body: m.body });
      return providerResult;
    },
  });
  enable();
});

describe("phone numbers", () => {
  it("normalises to E.164 and refuses what is ambiguous", () => {
    expect(sms.normalisePhone("+49 151 1234 5678")).toBe("+4915112345678");
    expect(sms.normalisePhone("+1 (415) 555-0100")).toBe("+14155550100");
    expect(sms.normalisePhone("0151 12345678")).toBeNull();
    expect(sms.normalisePhone("+0123456789")).toBeNull();
    expect(sms.normalisePhone("+49")).toBeNull();
    expect(sms.normalisePhone("+49abc")).toBeNull();
  });

  it("masks all but the country code and the last two digits", () => {
    expect(sms.maskPhone("+4915112345678")).toBe("+49*********78");
  });
});

describe("composeSms", () => {
  it("names the site, the subject and the link, and tells the reader how to stop", () => {
    const text = sms.composeSms("Acme", "API degraded", "https://s.example/incidents/4");
    expect(text).toBe(`Acme: API degraded https://s.example/incidents/4${sms.OPT_OUT_LINE}`);
  });

  it("keeps the link and the opt-out whole and trims the subject to fit", () => {
    const text = sms.composeSms("Acme", "x".repeat(1000), "https://s.example/incidents/4");
    expect(text.length).toBeLessThanOrEqual(300);
    expect(text.endsWith(`https://s.example/incidents/4${sms.OPT_OUT_LINE}`)).toBe(true);
    expect(text).toContain("…");
  });
});

describe("availability and the spend cap", () => {
  it("is unavailable with no provider, whatever the settings say", async () => {
    clearSmsProvider();
    expect(await sms.SmsAvailable()).toBe(false);
  });

  it("is unavailable until an operator switches it on", async () => {
    config = { enable: true, methods: { emails: {} } };
    expect(await sms.SmsAvailable()).toBe(false);
    config = { enable: false, methods: { sms: { enabled: true } } };
    expect(await sms.SmsAvailable()).toBe(false);
  });

  it("sends nothing while the monthly cap is unset", async () => {
    enable({ monthly_message_cap: undefined });
    const result = await sms.SendSms("+4915112345678", "hi", "r1");
    expect(result).toMatchObject({ ok: false, capped: true, permanent: true });
    expect(sent).toHaveLength(0);
  });

  it("stops at the cap", async () => {
    enable({ monthly_message_cap: 2, per_number_per_day: 99 });
    expect((await sms.SendSms("+4915112345678", "1", "a")).ok).toBe(true);
    expect((await sms.SendSms("+4915112345679", "2", "b")).ok).toBe(true);
    const third = await sms.SendSms("+4915112345670", "3", "c");
    expect(third).toMatchObject({ ok: false, capped: true });
    expect(third.error).toContain("allowance");
    expect(sent).toHaveLength(2);
  });

  it("limits one number per day without using up the cap for the others", async () => {
    enable({ monthly_message_cap: 100, per_number_per_day: 2 });
    await sms.SendSms("+4915112345678", "1", "a");
    await sms.SendSms("+4915112345678", "2", "b");
    const third = await sms.SendSms("+4915112345678", "3", "c");
    expect(third).toMatchObject({ ok: false, capped: true });
    expect((await sms.SendSms("+4915112345679", "other", "d")).ok).toBe(true);
    // The refused one gave its monthly unit back.
    expect(quotas.get(`${new Date().toISOString().slice(0, 7)}|org`)).toBe(3);
  });

  it("gives the allowance back when the provider fails", async () => {
    providerResult = { ok: false, error: "boom" };
    await sms.SendSms("+4915112345678", "1", "a");
    expect(quotas.get(`${new Date().toISOString().slice(0, 7)}|org`)).toBe(0);
  });

  it("never stores the number itself in a usage subject", async () => {
    await sms.SendSms("+4915112345678", "1", "a");
    expect([...quotas.keys()].join(" ")).not.toContain("4915112345678");
  });
});

describe("verification", () => {
  const start = (phone = "+4915112345678") => sms.StartSmsVerification(1, phone, "Acme");
  const codeSent = () => /code: (\d{6})/.exec(sent.at(-1)!.body)![1];

  it("sends a code and holds the number PENDING, which receives nothing", async () => {
    const result = await start();
    expect(result.success).toBe(true);
    expect(sent).toHaveLength(1);
    expect(methods.get(result.method_id!)).toMatchObject({
      status: "PENDING",
      method_type: "sms",
      method_value: "+4915112345678",
    });
  });

  it("stores the code as a hash, never as the code", async () => {
    const result = await start();
    expect(String(methods.get(result.method_id!)!.meta)).not.toContain(codeSent());
  });

  it("refuses a number without a country code", async () => {
    expect((await start("0151 123")).success).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("allows three codes a day to one number", async () => {
    enable({ monthly_message_cap: 100, per_number_per_day: 99 });
    for (let i = 0; i < 3; i++) expect((await start()).success).toBe(true);
    const fourth = await start();
    expect(fourth.success).toBe(false);
    expect(fourth.error).toContain("verification codes");
  });

  it("removes a number it could not send to, so nothing half-enrolled is left behind", async () => {
    providerResult = { ok: false, error: "x" };
    const result = await start();
    expect(result.success).toBe(false);
    expect(erased).toHaveBeenCalled();
  });

  it("caps the numbers one subscriber holds", async () => {
    await start("+4915112345671");
    await start("+4915112345672");
    expect((await start("+4915112345673")).error).toContain("at most two");
  });

  it("confirms the right code and turns the number on", async () => {
    const { method_id } = await start();
    const outcome = await sms.ConfirmSmsVerification(1, method_id!, codeSent());
    expect(outcome.success).toBe(true);
    expect(methods.get(method_id!)).toMatchObject({ status: "ACTIVE", meta: null });
  });

  it("rejects a wrong code and counts the attempt", async () => {
    const { method_id } = await start();
    const outcome = await sms.ConfirmSmsVerification(1, method_id!, "000000");
    expect(outcome).toEqual({ success: false, error: "That code is not right" });
    expect(JSON.parse(String(methods.get(method_id!)!.meta)).attempts).toBe(1);
  });

  it("burns the code after five wrong guesses, so the right one no longer works", async () => {
    const { method_id } = await start();
    const real = codeSent();
    for (let i = 0; i < sms.MAX_VERIFICATION_ATTEMPTS; i++) await sms.ConfirmSmsVerification(1, method_id!, "000000");
    const late = await sms.ConfirmSmsVerification(1, method_id!, real);
    expect(late.success).toBe(false);
    expect(methods.get(method_id!)!.status).toBe("PENDING");
  });

  it("rejects an expired code", async () => {
    const { method_id } = await start();
    const later = new Date(Date.now() + (sms.VERIFICATION_TTL_SECONDS + 5) * 1000);
    const outcome = await sms.ConfirmSmsVerification(1, method_id!, codeSent(), later);
    expect(outcome.error).toContain("expired");
  });

  it("will not confirm somebody else's number", async () => {
    const { method_id } = await start();
    expect((await sms.ConfirmSmsVerification(2, method_id!, codeSent())).success).toBe(false);
  });
});

describe("opt-out", () => {
  it("deletes every method holding the number, and only that number, and records the no", async () => {
    methods.set(1, { id: 1, method_type: "sms", method_value: "+4915112345678", status: "ACTIVE" });
    methods.set(2, { id: 2, method_type: "sms", method_value: "+4915112345678", status: "ACTIVE" });
    methods.set(3, { id: 3, method_type: "sms", method_value: "+4915112345679", status: "ACTIVE" });
    expect(await sms.RecordSmsOptOut("+49 151 1234 5678")).toBe(2);
    expect(erased.mock.calls.map((c) => c[0])).toEqual([1, 2]);
    expect(suppressed).toHaveBeenCalledWith("sms", "+4915112345678", "stop");
  });

  it("ignores something that is not a number", async () => {
    expect(await sms.RecordSmsOptOut("STOP")).toBe(0);
    expect(suppressed).not.toHaveBeenCalled();
  });
});

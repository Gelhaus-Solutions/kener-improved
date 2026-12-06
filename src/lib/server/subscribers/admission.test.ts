import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMock = {
  getSubscriberUserByEmail: vi.fn(),
  getSubscriberMethodByUserAndType: vi.fn(),
  createSubscriberUser: vi.fn(async (d: { email: string }) => ({ id: 7, email: d.email })),
  updateSubscriberUser: vi.fn(async () => 1),
  createSubscriberMethod: vi.fn(async () => ({ id: 70 })),
  createUserSubscriptionV2: vi.fn(async () => ({})),
  getStalePendingMethodIds: vi.fn(async () => [] as number[]),
};
vi.mock("../db/db.js", () => ({ default: dbMock }));
vi.mock("../controllers/siteDataController.js", () => ({ GetAllSiteData: vi.fn(async () => ({})) }));
vi.mock("../controllers/generalTemplateController.js", () => ({
  GetGeneralEmailTemplateById: vi.fn(async () => ({
    template_html_body: "h",
    template_subject: "s",
    template_text_body: "t",
  })),
}));
vi.mock("../notification/notification_utils.js", () => ({
  siteDataToVariables: vi.fn(() => ({ site_name: "Status", site_url: "https://status.example/" })),
}));
const push = vi.fn(async () => undefined);
vi.mock("../queues/emailQueue.js", () => ({ default: { push } }));
const isSuppressed = vi.fn(async () => false);
vi.mock("./suppression.js", () => ({ IsSuppressed: isSuppressed }));
const erase = vi.fn(async () => ({ success: true }));
vi.mock("./erasure.js", () => ({ EraseSubscriberMethod: erase }));
vi.mock("./unsubscribe.js", () => ({
  UnsubscribeHeaders: vi.fn((url: string, id: number) => ({ "List-Unsubscribe": `<${url}u/${id}>` })),
}));

const { AdmitSubscriber, ImportSubscribers, PurgeUnconfirmed, parseEmailList, isLawfulBasis, MAX_IMPORT_ROWS } =
  await import("./admission.js");

const base = { incidents: true, maintenances: false, added_by: "admin@example.com", source: "admin" as const };

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.getSubscriberUserByEmail.mockResolvedValue(undefined);
  dbMock.getSubscriberMethodByUserAndType.mockResolvedValue(undefined);
  isSuppressed.mockResolvedValue(false);
});

describe("AdmitSubscriber", () => {
  it("refuses an invalid address without touching anything", async () => {
    expect(await AdmitSubscriber("not an address", base)).toEqual({ status: "invalid" });
    expect(dbMock.createSubscriberMethod).not.toHaveBeenCalled();
  });

  it("refuses an address that unsubscribed", async () => {
    isSuppressed.mockResolvedValue(true);
    expect(await AdmitSubscriber("ada@example.com", base)).toEqual({ status: "suppressed" });
    expect(dbMock.createSubscriberMethod).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it("leaves an address that is already here as it is, whatever its state", async () => {
    dbMock.getSubscriberUserByEmail.mockResolvedValue({ id: 3, status: "ACTIVE" });
    dbMock.getSubscriberMethodByUserAndType.mockResolvedValue({ id: 33, status: "BOUNCED" });
    expect(await AdmitSubscriber("ada@example.com", { ...base, lawful_basis: "contract" })).toEqual({
      status: "exists",
      method_id: 33,
    });
    expect(dbMock.createSubscriberMethod).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it("invites by default: pending, subscriptions recorded, one mail with the unsubscribe header", async () => {
    const result = await AdmitSubscriber("  ADA@Example.com ", base);
    expect(result).toEqual({ status: "invited", method_id: 70 });
    expect(dbMock.createSubscriberUser).toHaveBeenCalledWith({ email: "ada@example.com", status: "PENDING" });
    expect(dbMock.createSubscriberMethod).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "PENDING",
        source: "admin",
        lawful_basis: null,
        added_by: "admin@example.com",
      }),
    );
    expect(dbMock.createUserSubscriptionV2).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledTimes(1);
    const job = (push.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(job.toEmails).toEqual(["ada@example.com"]);
    expect(job.headers).toEqual({ "List-Unsubscribe": "<https://status.example/u/70>" });
  });

  it("adds as active only under a lawful basis, and sends no invitation", async () => {
    const result = await AdmitSubscriber("ada@example.com", {
      ...base,
      maintenances: true,
      lawful_basis: "legitimate_interest",
    });
    expect(result).toEqual({ status: "added", method_id: 70 });
    expect(dbMock.createSubscriberUser).toHaveBeenCalledWith({ email: "ada@example.com", status: "ACTIVE" });
    expect(dbMock.createSubscriberMethod).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ACTIVE", lawful_basis: "legitimate_interest" }),
    );
    expect(dbMock.createUserSubscriptionV2).toHaveBeenCalledTimes(2);
    expect(push).not.toHaveBeenCalled();
  });

  it("activates an existing pending user only when added under a basis", async () => {
    dbMock.getSubscriberUserByEmail.mockResolvedValue({ id: 3, status: "PENDING" });
    await AdmitSubscriber("ada@example.com", { ...base, lawful_basis: "contract" });
    expect(dbMock.updateSubscriberUser).toHaveBeenCalledWith(3, { status: "ACTIVE" });
    expect(dbMock.createSubscriberUser).not.toHaveBeenCalled();

    dbMock.updateSubscriberUser.mockClear();
    await AdmitSubscriber("ada@example.com", base);
    expect(dbMock.updateSubscriberUser).not.toHaveBeenCalled();
  });

  it("creates no subscription for a class that was not chosen", async () => {
    await AdmitSubscriber("ada@example.com", { ...base, incidents: false, maintenances: false });
    expect(dbMock.createUserSubscriptionV2).not.toHaveBeenCalled();
  });
});

describe("parseEmailList", () => {
  it("reads the email column when there is a header", () => {
    expect(parseEmailList("name,Email\nAda,ADA@example.com\nBob,bob@example.com")).toEqual([
      "ada@example.com",
      "bob@example.com",
    ]);
  });

  it("takes every cell holding an @ when there is no header, and drops duplicates", () => {
    expect(
      parseEmailList('ada@example.com; bob@example.com\r\n\r\n"carol@example.com"\nAda@example.com\nnotes'),
    ).toEqual(["ada@example.com", "bob@example.com", "carol@example.com"]);
  });

  it("returns nothing for empty text", () => {
    expect(parseEmailList("  \n ")).toEqual([]);
  });
});

describe("isLawfulBasis", () => {
  it("knows the three bases and nothing else", () => {
    expect(isLawfulBasis("contract")).toBe(true);
    expect(isLawfulBasis("because")).toBe(false);
    expect(isLawfulBasis(undefined)).toBe(false);
  });
});

describe("ImportSubscribers", () => {
  it("refuses a list over the cap before touching anything", async () => {
    const emails = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `u${i}@example.com`);
    await expect(ImportSubscribers(emails, { ...base, source: "import" })).rejects.toThrow(/at most/);
    expect(dbMock.getSubscriberUserByEmail).not.toHaveBeenCalled();
  });

  it("answers per address and counts every outcome", async () => {
    isSuppressed.mockImplementation(async (_kind: never, value: string) => value === "no@example.com");
    dbMock.getSubscriberUserByEmail.mockImplementation(async (e: string) =>
      e === "here@example.com" ? { id: 1, status: "ACTIVE" } : undefined,
    );
    dbMock.getSubscriberMethodByUserAndType.mockImplementation(async (id: number) =>
      id === 1 ? { id: 5 } : undefined,
    );
    const summary = await ImportSubscribers(["new@example.com", "no@example.com", "here@example.com", "bad"], {
      ...base,
      source: "import",
    });
    expect(summary.total).toBe(4);
    expect(summary.counts).toEqual({ invited: 1, added: 0, exists: 1, suppressed: 1, invalid: 1 });
    expect(summary.rows).toEqual([
      { email: "new@example.com", status: "invited" },
      { email: "no@example.com", status: "suppressed" },
      { email: "here@example.com", status: "exists" },
      { email: "bad", status: "invalid" },
    ]);
  });
});

describe("PurgeUnconfirmed", () => {
  it("asks for invitations older than 30 days and phone numbers older than a day, and counts what it removed", async () => {
    dbMock.getStalePendingMethodIds.mockResolvedValue([1, 2, 3]);
    erase
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false })
      .mockResolvedValueOnce({ success: true });
    const now = new Date("2026-12-06T12:00:00Z");
    expect(await PurgeUnconfirmed(now)).toBe(2);
    const [invite, code] = dbMock.getStalePendingMethodIds.mock.calls[0] as unknown as [Date, Date];
    expect(invite.toISOString()).toBe("2026-11-06T12:00:00.000Z");
    expect(code.toISOString()).toBe("2026-12-05T12:00:00.000Z");
  });
});

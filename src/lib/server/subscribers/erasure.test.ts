import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMock = {
  getSubscriberMethodById: vi.fn(),
  getSubscriberUserById: vi.fn(),
  getSubscriberMethodsByUserId: vi.fn(),
  anonymiseSubscriberDeliveries: vi.fn(async () => 3),
  eraseSubscriberMethods: vi.fn(async () => undefined),
  deleteSubscriberUser: vi.fn(async () => 1),
  getSubscriberExportRows: vi.fn(),
  withTransaction: vi.fn(async (fn: () => Promise<unknown>) => await fn()),
};
vi.mock("../db/db.js", () => ({ default: dbMock }));

const { EraseSubscriber, EraseSubscriberMethod, ExportSubscriberData } = await import("./erasure.js");

const user = { id: 1, email: "ada@example.com" };
const email = { id: 10, subscriber_user_id: 1, method_type: "email", method_value: "ada@example.com" };
const hook = { id: 11, subscriber_user_id: 1, method_type: "webhook", method_value: "https://hooks.example/ada" };

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.getSubscriberUserById.mockResolvedValue(user);
});

describe("EraseSubscriberMethod", () => {
  it("fails for a method that is not there, touching nothing", async () => {
    dbMock.getSubscriberMethodById.mockResolvedValue(undefined);
    expect(await EraseSubscriberMethod(99)).toEqual({ success: false, error: "Subscriber not found" });
    expect(dbMock.eraseSubscriberMethods).not.toHaveBeenCalled();
  });

  it("scrubs the deliveries, then removes the method, then the subscriber when it was their last", async () => {
    dbMock.getSubscriberMethodById.mockResolvedValue(email);
    dbMock.getSubscriberMethodsByUserId.mockResolvedValue([]);
    const order: string[] = [];
    dbMock.anonymiseSubscriberDeliveries.mockImplementation(async () => (order.push("anonymise"), 3));
    dbMock.eraseSubscriberMethods.mockImplementation(async () => void order.push("erase"));
    dbMock.deleteSubscriberUser.mockImplementation(async () => (order.push("user"), 1));

    const result = await EraseSubscriberMethod(10);

    expect(result).toEqual({ success: true, anonymised_deliveries: 3, methods_erased: 1 });
    expect(order).toEqual(["anonymise", "erase", "user"]);
    expect(dbMock.anonymiseSubscriberDeliveries).toHaveBeenCalledWith([10], ["ada@example.com", "ada@example.com"]);
  });

  it("keeps the subscriber when another channel remains", async () => {
    dbMock.getSubscriberMethodById.mockResolvedValue(hook);
    dbMock.getSubscriberMethodsByUserId.mockResolvedValue([email]);
    await EraseSubscriberMethod(11);
    expect(dbMock.deleteSubscriberUser).not.toHaveBeenCalled();
  });

  it("runs as one transaction", async () => {
    dbMock.getSubscriberMethodById.mockResolvedValue(email);
    dbMock.getSubscriberMethodsByUserId.mockResolvedValue([]);
    await EraseSubscriberMethod(10);
    expect(dbMock.withTransaction).toHaveBeenCalledTimes(1);
  });
});

describe("EraseSubscriber", () => {
  it("removes every channel and the record, scrubbing the address and the URL", async () => {
    dbMock.getSubscriberMethodsByUserId.mockResolvedValue([email, hook]);
    const result = await EraseSubscriber(1);
    expect(result).toMatchObject({ success: true, methods_erased: 2 });
    expect(dbMock.eraseSubscriberMethods).toHaveBeenCalledWith([10, 11]);
    expect(dbMock.anonymiseSubscriberDeliveries).toHaveBeenCalledWith(
      [10, 11],
      ["ada@example.com", "ada@example.com", "https://hooks.example/ada"],
    );
    expect(dbMock.deleteSubscriberUser).toHaveBeenCalledWith(1);
  });

  it("fails for a subscriber that is not there", async () => {
    dbMock.getSubscriberUserById.mockResolvedValue(undefined);
    expect((await EraseSubscriber(5)).success).toBe(false);
    expect(dbMock.eraseSubscriberMethods).not.toHaveBeenCalled();
  });
});

describe("ExportSubscriberData", () => {
  it("hands back the subscription half only, with no account data", async () => {
    dbMock.getSubscriberExportRows.mockResolvedValue({
      subscribers: [{ id: 1, email: "ada@example.com", status: "ACTIVE" }],
      subscriberMethods: [{ id: 10, subscriber_user_id: 1, method_type: "email" }],
      subscriptions: [{ id: 1, subscriber_user_id: 1, event_class: "incidents" }],
      legacySubscriptions: [],
      deliveries: [{ id: 5, target_id: "10" }],
    });
    const out = await ExportSubscriberData("ada@example.com");
    expect(out).toHaveLength(1);
    expect(out[0].methods).toHaveLength(1);
    expect(out[0].deliveries).toEqual([{ id: 5, target_id: "10" }]);
    expect(JSON.stringify(out)).not.toMatch(/admin_accounts|sessions|password/);
  });
});

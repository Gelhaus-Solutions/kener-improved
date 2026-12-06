import { beforeEach, describe, expect, it, vi } from "vitest";

const search = vi.fn();
vi.mock("../db/db.js", () => ({
  default: {
    searchSubscriberMethods: (...args: unknown[]) => search(...args),
    getActiveClassesForMethods: async (ids: number[]) =>
      new Map(ids.map((id) => [id, new Set(id % 2 === 0 ? ["incidents"] : ["incidents", "maintenances"])])),
  },
}));

const { ListSubscribers, ExportSubscribersCsv, describeAddress, EXPORT_HEADER } = await import("./listing.js");

const row = (id: number, over: Record<string, unknown> = {}) => ({
  user_id: id,
  method_id: id,
  email: `u${id}@example.com`,
  method_type: "email",
  method_value: `u${id}@example.com`,
  status: "ACTIVE",
  confirmed_at: "2026-01-01",
  source: "self",
  lawful_basis: null,
  added_by: null,
  bounce_count: 0,
  bounced_at: null,
  bounce_reason: null,
  created_at: "2026-01-01",
  ...over,
});

describe("describeAddress", () => {
  it("shows an email address and a phone number as they are", () => {
    expect(describeAddress("email", "a@example.com")).toBe("a@example.com");
    expect(describeAddress("sms", "+4915112345678")).toBe("+4915112345678");
  });

  it("shows only the origin of a webhook, since the path is the credential", () => {
    expect(describeAddress("webhook", "https://hooks.slack.com/services/T000/B000/SECRET")).toBe(
      "https://hooks.slack.com",
    );
    expect(describeAddress("webhook", "not a url")).toBe("[invalid URL]");
  });
});

describe("ListSubscribers", () => {
  beforeEach(() => search.mockReset());

  it("passes the filter and the page through and shapes the rows", async () => {
    search.mockResolvedValue({ rows: [row(1), row(2)], total: 25 });
    const out = await ListSubscribers({ search: "u", method_type: "email", status: "BOUNCED" }, 2, 10);
    expect(search).toHaveBeenCalledWith({ search: "u", method_type: "email", status: "BOUNCED", page: 2, limit: 10 });
    expect(out.totalPages).toBe(3);
    expect(out.subscribers.map((s) => [s.method_id, s.incidents_enabled, s.maintenances_enabled])).toEqual([
      [1, true, true],
      [2, true, false],
    ]);
  });

  it("never returns a webhook's full URL", async () => {
    search.mockResolvedValue({
      rows: [row(1, { method_type: "webhook", method_value: "https://hooks.example/a/secret" })],
      total: 1,
    });
    const out = await ListSubscribers({}, 1, 10);
    expect(out.subscribers[0].address).toBe("https://hooks.example");
    expect(JSON.stringify(out)).not.toContain("secret");
  });
});

describe("ExportSubscribersCsv", () => {
  beforeEach(() => search.mockReset());

  it("writes the header and one line per method", async () => {
    search.mockResolvedValueOnce({ rows: [row(1), row(2)], total: 2 });
    const out = await ExportSubscribersCsv({});
    const lines = out.csv.trim().split("\r\n");
    expect(lines[0]).toBe(EXPORT_HEADER.join(","));
    expect(lines).toHaveLength(3);
    expect(out.count).toBe(2);
    expect(out.truncated).toBe(false);
  });

  it("defuses a hostile address", async () => {
    search.mockResolvedValueOnce({ rows: [row(1, { email: "=cmd|' /C calc'!A0" })], total: 1 });
    const out = await ExportSubscribersCsv({});
    expect(out.csv).toContain("1,1,'=cmd|' /C calc'!A0,email,");
  });

  it("reads page after page until a short one", async () => {
    const full = Array.from({ length: 1000 }, (_, i) => row(i + 1));
    search.mockResolvedValueOnce({ rows: full, total: 1001 }).mockResolvedValueOnce({ rows: [row(1001)], total: 1001 });
    const out = await ExportSubscribersCsv({});
    expect(out.count).toBe(1001);
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[1][0].page).toBe(2);
  });

  it("exports an empty list as just the header", async () => {
    search.mockResolvedValueOnce({ rows: [], total: 0 });
    const out = await ExportSubscribersCsv({});
    expect(out.count).toBe(0);
    expect(out.csv).toBe(EXPORT_HEADER.join(",") + "\r\n");
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/server/audit/writer.js", () => ({ record: vi.fn() }));
const admit = vi.fn();
const importAll = vi.fn();
const listSubscribers = vi.fn(async () => ({ rows: [], total: 0 }));
const exportCsv = vi.fn(async () => ({ csv: "a", count: 1 }));
vi.mock("$lib/server/subscribers/admission.js", () => ({
  AdmitSubscriber: admit,
  ImportSubscribers: importAll,
  MAX_IMPORT_ROWS: 1000,
  isLawfulBasis: (v: unknown) => ["consent_recorded", "contract", "legitimate_interest"].includes(v as string),
  parseEmailList: (t: string) => t.split(/\s+/).filter((x) => x.includes("@")),
}));
vi.mock("$lib/server/subscribers/listing.js", () => ({
  ListSubscribers: listSubscribers,
  ExportSubscribersCsv: exportCsv,
}));

const auditModule = await import("../../middleware/audit.js");
const redactModule = await import("$lib/server/audit/redact.js");
const add = (await import("./adminAddSubscriber.js")).default;
const imp = (await import("./importSubscribers.js")).default;
const exp = (await import("./exportSubscribers.js")).default;
const list = (await import("./getAdminSubscribers.js")).default;

const ctx = { user: { id: 4, email: "admin@example.com" } } as never;

beforeEach(() => vi.clearAllMocks());

describe("adminAddSubscriber", () => {
  it("needs an address and a known basis", () => {
    expect(() => add.schema({ email: " " })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => add.schema({ email: "a@b.c", lawful_basis: "because" })).toThrow(
      expect.objectContaining({ status: 400 }),
    );
  });

  it("is an invitation unless a basis is given", () => {
    expect(add.schema({ email: " a@b.c ", incidents: true })).toEqual({
      email: "a@b.c",
      incidents: true,
      maintenances: false,
      lawful_basis: undefined,
    });
    expect(add.schema({ email: "a@b.c", lawful_basis: "contract" }).lawful_basis).toBe("contract");
    expect(add.schema({ email: "a@b.c", lawful_basis: "" }).lawful_basis).toBeUndefined();
  });

  it("passes who did it and where from, and answers with the outcome", async () => {
    admit.mockResolvedValue({ status: "invited", method_id: 9 });
    const out = await add.handler({ email: "a@b.c", incidents: true, maintenances: true }, ctx);
    expect(out).toEqual({ success: true, status: "invited", method_id: 9 });
    expect(admit).toHaveBeenCalledWith(
      "a@b.c",
      expect.objectContaining({ added_by: "admin@example.com", source: "admin" }),
    );
  });

  it.each([
    ["invalid", 400],
    ["suppressed", 409],
    ["exists", 409],
  ])("turns %s into a %i", async (status, code) => {
    admit.mockResolvedValue({ status });
    await expect(add.handler({ email: "a@b.c", incidents: true, maintenances: true }, ctx)).rejects.toMatchObject({
      status: code,
    });
  });

  it("falls back to the user id when there is no email", async () => {
    admit.mockResolvedValue({ status: "added", method_id: 1 });
    await add.handler({ email: "a@b.c", incidents: true, maintenances: true }, { user: { id: 4 } } as never);
    expect(admit).toHaveBeenCalledWith("a@b.c", expect.objectContaining({ added_by: "4" }));
  });
});

describe("importSubscribers", () => {
  it("reads addresses from the list or the text, and refuses none, too many or too large", () => {
    expect(imp.schema({ emails: ["a@b.c", 5] }).emails).toEqual(["a@b.c", "5"]);
    expect(imp.schema({ csv: "a@b.c\nd@e.f" }).emails).toEqual(["a@b.c", "d@e.f"]);
    expect(() => imp.schema({ csv: "nothing here" })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => imp.schema({ emails: Array.from({ length: 1001 }, () => "a@b.c") })).toThrow(
      expect.objectContaining({ status: 400 }),
    );
    expect(() => imp.schema({ csv: "x".repeat(1_000_001) })).toThrow(expect.objectContaining({ status: 413 }));
  });

  it("defaults to both classes and to an invitation", () => {
    expect(imp.schema({ emails: ["a@b.c"] })).toMatchObject({
      incidents: true,
      maintenances: true,
      lawful_basis: undefined,
    });
    expect(imp.schema({ emails: ["a@b.c"], incidents: false }).incidents).toBe(false);
    expect(() => imp.schema({ emails: ["a@b.c"], lawful_basis: "x" })).toThrow(
      expect.objectContaining({ status: 400 }),
    );
  });

  it("imports as the caller, with source import", async () => {
    importAll.mockResolvedValue({ total: 1, counts: {}, rows: [] });
    await imp.handler({ emails: ["a@b.c"], incidents: true, maintenances: true, lawful_basis: "contract" }, ctx);
    expect(importAll).toHaveBeenCalledWith(
      ["a@b.c"],
      expect.objectContaining({ added_by: "admin@example.com", source: "import", lawful_basis: "contract" }),
    );
  });
});

describe("exportSubscribers", () => {
  it("accepts only known channels and trims the search", () => {
    expect(() => exp.schema({ method_type: "fax" })).toThrow(expect.objectContaining({ status: 400 }));
    expect(exp.schema({ method_type: "sms", status: "ALL", search: "x".repeat(300) })).toMatchObject({
      method_type: "sms",
      status: undefined,
    });
    expect(exp.schema({ search: "x".repeat(300) }).search).toHaveLength(200);
  });

  it("answers with a dated file name and the csv", async () => {
    const out = await exp.handler({}, ctx);
    expect(out.filename).toMatch(/^subscribers-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(out).toMatchObject({ csv: "a", count: 1 });
  });
});

describe("getAdminSubscribers", () => {
  it("defaults to active email subscribers, page 1", () => {
    expect(list.schema({})).toEqual({
      page: 1,
      limit: 10,
      search: undefined,
      method_type: "email",
      status: "ACTIVE",
      source: undefined,
    });
  });

  it("clamps the page size, reads ALL as no filter and refuses unknown values", () => {
    expect(list.schema({ page: "-3", limit: "9999", status: "ALL" })).toMatchObject({
      page: 1,
      limit: 200,
      status: undefined,
    });
    expect(() => list.schema({ method_type: "fax" })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => list.schema({ status: "GONE" })).toThrow(expect.objectContaining({ status: 400 }));
  });

  it("hands the filter and the page to the listing", async () => {
    await list.handler({ page: 2, limit: 5, method_type: "webhook", status: "BOUNCED", search: "x" }, ctx);
    expect(listSubscribers).toHaveBeenCalledWith({ method_type: "webhook", status: "BOUNCED", search: "x" }, 2, 5);
  });
});

// Q201: the audit row and the event name a subscriber by method id and a keyed
// hash, never by address.
describe("what the audit log and the events keep", () => {
  const { auditPayloadOf } = auditModule;
  const address = "ada.lovelace@example.com";

  it("records an added subscriber by method id and hash", () => {
    const kept = auditPayloadOf(
      add,
      { email: address, incidents: true, maintenances: false, lawful_basis: "contract" },
      { success: true, status: "added", method_id: 9 },
    );
    expect(kept).toMatchObject({ id: 9, status: "added", lawful_basis: "contract", incidents: true });
    expect(kept.email_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(kept)).not.toContain("lovelace");
    expect(JSON.stringify(redactModule.redact(kept))).not.toContain("lovelace");
  });

  it("gives the same hash for the same address, whatever its case", () => {
    const a = auditPayloadOf(add, { email: address }, undefined);
    const b = auditPayloadOf(add, { email: ` ${address.toUpperCase()}` }, undefined);
    expect(a.email_hash).toBe(b.email_hash);
  });

  it("holds no address even when the call failed on a malformed payload", () => {
    const kept = auditPayloadOf(add, { email: { weird: address } } as never, undefined);
    expect(JSON.stringify(kept)).not.toContain("lovelace");
    const empty = auditPayloadOf(add, null as never, undefined);
    expect(empty).toEqual({});
  });

  it("records an import as counts and one hash of the list", () => {
    const emails = [address, "bob@example.com"];
    const kept = auditPayloadOf(
      imp,
      { emails, incidents: true, maintenances: true },
      { total: 2, counts: { invited: 2 }, rows: [{ email: address, status: "invited" }] },
    );
    expect(kept).toMatchObject({ total: 2, counts: { invited: 2 } });
    expect(JSON.stringify(kept)).not.toContain("lovelace");
    expect(JSON.stringify(kept)).not.toContain("bob@");
    const reordered = auditPayloadOf(imp, { emails: [...emails].reverse() }, undefined);
    expect(reordered.list_hash).toBe(kept.list_hash);
  });

  it("records an export's filter and count but not the search text or the file", () => {
    const kept = auditPayloadOf(exp, { search: address, method_type: "email" }, { csv: address, count: 3 });
    expect(kept).toEqual({ method_type: "email", status: undefined, source: undefined, searched: true, count: 3 });
  });

  it("records a refused list read without its search text", () => {
    const kept = auditPayloadOf(list, { search: address, method_type: "email", status: "ACTIVE" }, undefined);
    expect(JSON.stringify(kept)).not.toContain("lovelace");
  });

  it("changes nothing for an action that does not declare it", () => {
    const data = { id: 5, email: address };
    expect(auditPayloadOf({ action: "x", handler: async () => 1 } as never, data, undefined)).toBe(data);
    expect(auditPayloadOf(undefined, data, undefined)).toBe(data);
  });
});

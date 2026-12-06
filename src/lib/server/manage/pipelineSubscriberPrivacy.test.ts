import { beforeEach, describe, expect, it, vi } from "vitest";

// Q201 through the real pipeline: whatever a subscriber action does, the event
// and the audit row name the subscriber by method id and a keyed hash, and the
// address appears in neither. Every middleware in front of the handler is
// stubbed; the registry entry, the pipeline, the audit and event middleware are
// the real ones, because the wiring between them is what is under test.

const ADDRESS = "ada.lovelace@example.com";

const hoisted = vi.hoisted(() => ({
  admit: vi.fn(),
  emit: vi.fn(async () => ({ id: "E1" })),
  record: vi.fn(),
}));

vi.mock("$lib/server/subscribers/admission.js", () => ({
  AdmitSubscriber: hoisted.admit,
  ImportSubscribers: vi.fn(),
  MAX_IMPORT_ROWS: 1000,
  isLawfulBasis: (v: unknown) => ["consent_recorded", "contract", "legitimate_interest"].includes(v as string),
  parseEmailList: (t: string) => t.split(/\s+/).filter((x) => x.includes("@")),
}));
vi.mock("$lib/server/events/emit.js", () => ({ emit: hoisted.emit }));
vi.mock("$lib/server/audit/writer.js", () => ({ record: hoisted.record }));

vi.mock("./middleware/authenticate.js", () => ({
  authenticate: async () => ({
    user: { id: 4, email: "admin@example.com" },
    permissions: ["subscribers.write"],
    session: { active_org_id: 1 },
  }),
}));
vi.mock("./middleware/requireMfa.js", () => ({ requireMfaEnrolment: async () => undefined }));
vi.mock("./middleware/requireOrg.js", () => ({ requireOrg: async () => 1 }));
vi.mock("./middleware/authorize.js", () => ({
  authorize: () => undefined,
  isKnownAction: () => true,
  resolvedPermission: () => "subscribers.write",
}));
vi.mock("./middleware/requireSuperadmin.js", () => ({ requireSuperadmin: () => undefined }));
vi.mock("./middleware/rateLimit.js", () => ({ rateLimit: async () => undefined }));
vi.mock("./registry.js", async () => {
  const add = (await import("./actions/subscribers/adminAddSubscriber.js")).default;
  return { getActionDefinition: (name: string) => (name === "adminAddSubscriber" ? add : undefined) };
});

const { runAction } = await import("./pipeline.js");

function request(data: Record<string, unknown>) {
  return {
    request: new Request("http://localhost/manage/api", {
      method: "POST",
      body: JSON.stringify({ action: "adminAddSubscriber", data }),
    }),
    cookies: {},
    locals: { requestId: "req-1" },
    getClientAddress: () => "10.0.0.1",
  } as never;
}

function everythingKept(): string {
  return JSON.stringify([hoisted.emit.mock.calls, hoisted.record.mock.calls]);
}

beforeEach(() => vi.clearAllMocks());

describe("adminAddSubscriber through the pipeline", () => {
  it("emits the event with the method id as its aggregate and no address in the payload", async () => {
    hoisted.admit.mockResolvedValue({ status: "invited", method_id: 42 });
    const res = await runAction(request({ email: ADDRESS, incidents: true }));
    expect(res.status).toBe(200);

    expect(hoisted.emit).toHaveBeenCalledTimes(1);
    const event = (hoisted.emit.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(event.type).toBe("subscriber.created");
    expect(event.aggregate_id).toBe("42");
    expect(event.payload).toMatchObject({ id: 42, status: "invited", incidents: true });
    expect((event.payload as { email_hash: string }).email_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(event)).not.toContain("lovelace");
  });

  it("writes the audit row against the method id with the hash and no address", async () => {
    hoisted.admit.mockResolvedValue({ status: "invited", method_id: 42 });
    await runAction(request({ email: ADDRESS }));

    expect(hoisted.record).toHaveBeenCalledTimes(1);
    const row = (hoisted.record.mock.calls[0] as unknown as [Record<string, string>])[0];
    expect(row.target_id).toBe("42");
    expect(row.target_type).toBe("subscriber");
    expect(JSON.parse(row.meta_json)).toMatchObject({ id: 42, status: "invited" });
    expect(JSON.parse(row.meta_json).email_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(everythingKept()).not.toContain("lovelace");
  });

  it("keeps the same hash on the event and on the audit row", async () => {
    hoisted.admit.mockResolvedValue({ status: "invited", method_id: 42 });
    await runAction(request({ email: ADDRESS }));
    const event = (hoisted.emit.mock.calls[0] as unknown as [{ payload: { email_hash: string } }])[0];
    const row = (hoisted.record.mock.calls[0] as unknown as [{ meta_json: string }])[0];
    expect(JSON.parse(row.meta_json).email_hash).toBe(event.payload.email_hash);
  });

  it("records a refused add without the address and emits nothing", async () => {
    hoisted.admit.mockResolvedValue({ status: "suppressed" });
    const res = await runAction(request({ email: ADDRESS }));
    expect(res.status).toBe(409);

    expect(hoisted.emit).not.toHaveBeenCalled();
    expect(hoisted.record).toHaveBeenCalledTimes(1);
    const row = (hoisted.record.mock.calls[0] as unknown as [Record<string, string | number>])[0];
    expect(row.outcome).toBe("error");
    expect(row.target_id).toBeNull();
    expect(JSON.parse(row.meta_json as string).email_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(everythingKept()).not.toContain("lovelace");
  });

  it("records an add that failed in the handler without the address", async () => {
    hoisted.admit.mockRejectedValue(new Error("database is down"));
    const res = await runAction(request({ email: ADDRESS }));
    expect(res.status).toBe(500);
    expect(hoisted.record).toHaveBeenCalledTimes(1);
    expect(everythingKept()).not.toContain("lovelace");
  });

  it("records a payload the schema refuses without the address", async () => {
    const res = await runAction(request({ email: ADDRESS, lawful_basis: "because" }));
    expect(res.status).toBe(400);
    expect(hoisted.admit).not.toHaveBeenCalled();
    expect(everythingKept()).not.toContain("lovelace");
  });
});

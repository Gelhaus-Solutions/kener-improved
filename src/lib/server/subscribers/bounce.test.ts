import { beforeEach, describe, expect, it, vi } from "vitest";

const methods = new Map<number, Record<string, unknown>>();
const dbMock = {
  getSubscriberMethodsByValue: vi.fn(async (_type: string, value: string) =>
    [...methods.values()].filter((m) => m.method_value === value),
  ),
  markMethodBounced: vi.fn(async (id: number, reason: string) => {
    Object.assign(methods.get(id)!, { status: "BOUNCED", bounce_reason: reason });
  }),
  incrementMethodBounce: vi.fn(async (id: number) => {
    const m = methods.get(id)!;
    m.bounce_count = Number(m.bounce_count) + 1;
    return m.bounce_count as number;
  }),
  resetMethodBounce: vi.fn(async (id: number) => {
    methods.get(id)!.bounce_count = 0;
  }),
};
vi.mock("../db/db.js", () => ({ default: dbMock }));

const { classifyEmailFailure, RecordEmailFailure, RecordEmailSuccess, SOFT_BOUNCE_LIMIT } = await import("./bounce.js");

const smtp = (responseCode: number, response: string) => Object.assign(new Error(response), { responseCode, response });

describe("classifyEmailFailure", () => {
  it("reads a missing mailbox as a hard bounce", () => {
    expect(classifyEmailFailure(smtp(550, "550 5.1.1 The email account that you tried to reach does not exist"))).toBe(
      "hard",
    );
    expect(classifyEmailFailure(smtp(550, "550 User unknown"))).toBe("hard");
    expect(classifyEmailFailure(new Error("Resend API error: The recipient address is invalid"))).toBe("none");
    expect(classifyEmailFailure(new Error("Resend API error: Mailbox does not exist"))).toBe("hard");
  });

  it("reads a 4xx, a full mailbox and greylisting as soft", () => {
    expect(classifyEmailFailure(smtp(451, "451 4.3.0 Temporary failure"))).toBe("soft");
    expect(classifyEmailFailure(smtp(552, "552 5.2.2 Mailbox full"))).toBe("soft");
    expect(classifyEmailFailure(smtp(450, "450 4.2.0 try again later"))).toBe("soft");
  });

  it("does not blame the recipient for a refusal that is about the sender", () => {
    expect(classifyEmailFailure(smtp(550, "550 5.7.1 Message rejected as spam"))).toBe("none");
    expect(classifyEmailFailure(smtp(554, "554 Blocked by policy"))).toBe("none");
    expect(classifyEmailFailure(smtp(421, "421 4.7.0 Rate limited, spam suspected"))).toBe("none");
  });

  it("does not blame the recipient for our own connection trouble", () => {
    expect(
      classifyEmailFailure(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:25"), { code: "ECONNREFUSED" })),
    ).toBe("none");
    expect(classifyEmailFailure(new Error("Email not configured properly."))).toBe("none");
    expect(classifyEmailFailure(undefined)).toBe("none");
  });

  it("leaves a bare 5xx with no reason alone", () => {
    expect(classifyEmailFailure(smtp(554, "554 Transaction failed"))).toBe("none");
  });
});

describe("RecordEmailFailure", () => {
  beforeEach(() => {
    methods.clear();
    methods.set(1, { id: 1, method_value: "a@example.com", status: "ACTIVE", bounce_count: 0 });
    methods.set(2, { id: 2, method_value: "a@example.com", status: "INACTIVE", bounce_count: 0 });
    vi.clearAllMocks();
  });

  it("takes an address out of delivery on the first hard bounce", async () => {
    const result = await RecordEmailFailure("a@example.com", smtp(550, "550 5.1.1 User unknown"), false);
    expect(result).toEqual({ kind: "hard", bounced: 1 });
    expect(methods.get(1)!.status).toBe("BOUNCED");
    expect(methods.get(1)!.bounce_reason).toContain("User unknown");
  });

  it("leaves a method that is not active alone", async () => {
    await RecordEmailFailure("a@example.com", smtp(550, "550 User unknown"), false);
    expect(methods.get(2)!.status).toBe("INACTIVE");
  });

  it("counts a soft bounce only on a job's last attempt", async () => {
    await RecordEmailFailure("a@example.com", smtp(451, "451 try again later"), false);
    expect(dbMock.incrementMethodBounce).not.toHaveBeenCalled();
    await RecordEmailFailure("a@example.com", smtp(451, "451 try again later"), true);
    expect(methods.get(1)!.bounce_count).toBe(1);
    expect(methods.get(1)!.status).toBe("ACTIVE");
  });

  it("gives an address up after the soft limit, from separate notifications", async () => {
    for (let i = 0; i < SOFT_BOUNCE_LIMIT; i++) {
      await RecordEmailFailure("a@example.com", smtp(552, "552 Mailbox full"), true);
    }
    expect(methods.get(1)!.status).toBe("BOUNCED");
  });

  it("does nothing for a failure that is not about the mailbox", async () => {
    const result = await RecordEmailFailure("a@example.com", new Error("connect ETIMEDOUT"), true);
    expect(result).toEqual({ kind: "none", bounced: 0 });
    expect(methods.get(1)!.status).toBe("ACTIVE");
  });

  it("forgives earlier soft bounces once a delivery gets through", async () => {
    methods.get(1)!.bounce_count = 2;
    await RecordEmailSuccess("a@example.com");
    expect(methods.get(1)!.bounce_count).toBe(0);
    await RecordEmailSuccess("a@example.com");
    expect(dbMock.resetMethodBounce).toHaveBeenCalledTimes(1);
  });
});

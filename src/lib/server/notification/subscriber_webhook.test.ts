import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import {
  buildSubscriberBody,
  challengeEndpoint,
  checkSubscriberUrl,
  newSubscriberSecret,
  openSubscriberSecret,
  postToSubscriber,
  sealSubscriberSecret,
} from "./subscriber_webhook.js";
import type { SubscriptionVariableMap } from "./types.js";

// A literal public address: no DNS lookup, so the address guard runs without a network.
const URL_OK = "https://93.184.216.34/hook";

const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  delete process.env.KENER_ALLOW_PRIVATE_WEBHOOKS;
});
afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

const reply = (status: number, body = "") => new Response(body, { status });

describe("checkSubscriberUrl", () => {
  it("accepts an https URL on a public address", async () => {
    expect(await checkSubscriberUrl(URL_OK)).toEqual({ ok: true, error: null });
  });

  it.each([
    ["http://93.184.216.34/hook", "https"],
    ["https://user:pass@93.184.216.34/hook", "credentials"],
    ["https://93.184.216.34/{{SECRET}}", "template"],
    ["https://127.0.0.1/hook", "private"],
    ["https://169.254.169.254/latest/meta-data", "private"],
    ["not a url", "valid"],
    ["", "characters"],
  ])("refuses %s", async (url, reason) => {
    const verdict = await checkSubscriberUrl(url);
    expect(verdict.ok).toBe(false);
    expect(verdict.error).toContain(reason);
  });

  it("refuses an IPv6 literal, whichever it is", async () => {
    // The shared guard reads a bracketed host as a name and fails to resolve it,
    // so even a public literal is refused. Closed, and for the wrong reason.
    expect((await checkSubscriberUrl("https://[::1]/hook")).ok).toBe(false);
  });

  it("refuses a URL longer than the column", async () => {
    expect((await checkSubscriberUrl(`https://93.184.216.34/${"a".repeat(500)}`)).ok).toBe(false);
  });

  it("lets an operator who opted into private addresses use plain http", async () => {
    process.env.KENER_ALLOW_PRIVATE_WEBHOOKS = "true";
    expect((await checkSubscriberUrl("http://10.0.0.5/hook")).ok).toBe(true);
  });
});

describe("secrets", () => {
  it("makes a fresh secret each time and seals it reversibly", () => {
    const a = newSubscriberSecret();
    expect(a).toMatch(/^whsub_/);
    expect(newSubscriberSecret()).not.toBe(a);
    const sealed = sealSubscriberSecret(a);
    expect(sealed).not.toContain(a);
    expect(openSubscriberSecret(sealed)).toBe(a);
    expect(openSubscriberSecret(null)).toBeNull();
  });
});

describe("buildSubscriberBody", () => {
  const variables = {
    title: "API degraded",
    update_subject: "[#4:INVESTIGATING] API degraded",
    update_text: "<p>We are <b>looking</b> into it.</p>",
    cta_url: "https://status.example/incidents/4",
    update_state: "INVESTIGATING",
    incident_impact: "",
    event_type: "incidents",
  } as unknown as SubscriptionVariableMap;

  it("carries what the status page shows and nothing internal", () => {
    const body = buildSubscriberBody({ event_id: "01E", type: "incident.comment_added", occurred_at: 5 }, variables);
    expect(body).toEqual({
      id: "01E",
      type: "incident.comment_added",
      event_class: "incidents",
      occurred_at: 5,
      title: "API degraded",
      subject: "[#4:INVESTIGATING] API degraded",
      message_html: "<p>We are <b>looking</b> into it.</p>",
      message_text: "We are looking into it.",
      url: "https://status.example/incidents/4",
      state: "INVESTIGATING",
      impact: null,
    });
  });
});

describe("postToSubscriber", () => {
  const args = {
    url: URL_OK,
    secret: "whsub_secret",
    body: '{"a":1}',
    now: 1_800_000_000,
    eventId: "01E",
    eventType: "incident.comment_added",
    subscriptionId: 9,
  };

  it("signs the body the way an operator webhook does, so one verifier serves both", async () => {
    fetchMock.mockResolvedValue(reply(200, "ok"));
    const result = await postToSubscriber(args);
    expect(result.ok).toBe(true);

    const init = fetchMock.mock.calls[0][1] as RequestInit & { headers: Record<string, string> };
    const expected = createHmac("sha256", "whsub_secret").update(`${args.now}.${args.body}`).digest("hex");
    expect(init.headers["kener-signature"]).toBe(`t=${args.now},v1=${expected}`);
    expect(init.headers["kener-subscription-id"]).toBe("9");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(init.body).toBe(args.body);
  });

  it("does not put the signature in the stored request", async () => {
    fetchMock.mockResolvedValue(reply(200));
    const result = await postToSubscriber(args);
    expect(result.request_headers?.["kener-signature"]).toContain("v1=[redacted]");
  });

  it("never sends to an address the guard refuses", async () => {
    const result = await postToSubscriber({ ...args, url: "https://127.0.0.1/hook" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, permanent: true });
  });

  it("retries a 5xx, a 429 and a 408, and stops on other 4xx and on a redirect", async () => {
    const verdicts: Record<number, boolean> = {};
    for (const status of [500, 503, 429, 408, 400, 404, 301]) {
      fetchMock.mockResolvedValueOnce(reply(status));
      verdicts[status] = (await postToSubscriber(args)).permanent;
    }
    expect(verdicts).toEqual({ 500: false, 503: false, 429: false, 408: false, 400: true, 404: true, 301: true });
  });

  it("reads 410 as the receiver never wanting this again", async () => {
    fetchMock.mockResolvedValue(reply(410));
    expect(await postToSubscriber(args)).toMatchObject({ ok: false, gone: true, permanent: true });
  });

  it("treats a network failure as retryable", async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } }));
    expect(await postToSubscriber(args)).toMatchObject({ ok: false, permanent: false, status: null });
  });
});

describe("challengeEndpoint", () => {
  const challengeSent = () =>
    JSON.parse(String((fetchMock.mock.calls.at(-1)?.[1] as RequestInit).body)).challenge as string;

  it("accepts an endpoint that returns the challenge as JSON", async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      reply(200, JSON.stringify({ challenge: JSON.parse(String(init.body)).challenge })),
    );
    expect(await challengeEndpoint(URL_OK, "s", 1)).toEqual({ ok: true, error: null });
  });

  it("accepts an endpoint that returns the bare challenge", async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      reply(200, JSON.parse(String(init.body)).challenge),
    );
    expect((await challengeEndpoint(URL_OK, "s", 1)).ok).toBe(true);
  });

  it("refuses an endpoint that answers 200 without the challenge", async () => {
    fetchMock.mockResolvedValue(reply(200, "ok"));
    const verdict = await challengeEndpoint(URL_OK, "s", 1);
    expect(verdict).toEqual({ ok: false, error: "The endpoint did not return the challenge" });
    expect(challengeSent().length).toBeGreaterThan(20);
  });

  it("refuses an endpoint that errors", async () => {
    fetchMock.mockResolvedValue(reply(500));
    expect((await challengeEndpoint(URL_OK, "s", 1)).ok).toBe(false);
  });

  it("asks a different question every time", async () => {
    fetchMock.mockResolvedValue(reply(200, "x"));
    await challengeEndpoint(URL_OK, "s", 1);
    const first = challengeSent();
    await challengeEndpoint(URL_OK, "s", 1);
    expect(challengeSent()).not.toBe(first);
  });
});

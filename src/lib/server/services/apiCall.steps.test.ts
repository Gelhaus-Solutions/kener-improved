import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import ApiCall from "./apiCall";
import type { ApiMonitor } from "../types/monitor";

vi.mock("axios", () => ({ default: vi.fn() }));
const mockedAxios = vi.mocked(axios);

const login = {
  name: "login",
  method: "POST",
  url: "https://auth.example.com/token",
  body: '{"user":"probe"}',
  extract: [{ variable: "token", from: "json" as const, path: "access_token" }],
};

const monitor = (td: Partial<NonNullable<ApiMonitor["type_data"]>> = {}): ApiMonitor =>
  ({
    tag: "flow",
    type_data: {
      url: "https://api.example.com/orders/{{token}}",
      method: "POST",
      body: '{"t":"{{token}}"}',
      headers: [{ key: "Authorization", value: "Bearer {{token}}" }],
      steps: [login],
      ...td,
    },
  }) as ApiMonitor;

const reply = (status: number, data: unknown = "", headers: Record<string, unknown> = {}) => ({
  status,
  data: typeof data === "string" ? data : JSON.stringify(data),
  headers,
});
const callOf = (index: number) => ({
  url: mockedAxios.mock.calls[index][0] as string,
  options: mockedAxios.mock.calls[index][1] as Record<string, any>,
});

beforeEach(() => {
  mockedAxios.mockReset();
});

describe("a multi-step API check", () => {
  it("carries a value from one response into the monitored request", async () => {
    mockedAxios.mockResolvedValueOnce(reply(200, { access_token: "tok-1" })).mockResolvedValueOnce(reply(200, "ok"));

    const result = await new ApiCall(monitor()).execute();

    expect(result).toMatchObject({ status: "UP", type: "REALTIME" });
    expect(mockedAxios).toHaveBeenCalledTimes(2);
    expect(callOf(0).url).toBe("https://auth.example.com/token");
    expect(callOf(1).url).toBe("https://api.example.com/orders/tok-1");
    expect(callOf(1).options.data).toBe('{"t":"tok-1"}');
    expect(callOf(1).options.headers.Authorization).toBe("Bearer tok-1");
  });

  it("feeds a later step from an earlier one", async () => {
    const second = {
      name: "session",
      method: "GET",
      url: "https://api.example.com/session",
      headers: [{ key: "X-Token", value: "{{token}}" }],
      extract: [{ variable: "session", from: "header" as const, path: "x-session" }],
    };
    mockedAxios
      .mockResolvedValueOnce(reply(200, { access_token: "tok-1" }))
      .mockResolvedValueOnce(reply(200, "", { "X-Session": "s-9" }))
      .mockResolvedValueOnce(reply(200, "ok"));

    const result = await new ApiCall(
      monitor({ steps: [login, second], url: "https://api.example.com/{{session}}" }),
    ).execute();

    expect(result.status).toBe("UP");
    expect(callOf(1).options.headers["X-Token"]).toBe("tok-1");
    expect(callOf(2).url).toBe("https://api.example.com/s-9");
  });

  it("stops at a step that answers with an error status and sends nothing after it", async () => {
    mockedAxios.mockResolvedValueOnce(reply(401, "denied"));

    const result = await new ApiCall(monitor()).execute();

    expect(result).toMatchObject({
      status: "DOWN",
      type: "ERROR",
      error_message: "Step 1 (login): answered with status 401",
    });
    expect(mockedAxios).toHaveBeenCalledTimes(1);
  });

  it("says which value it could not extract, without repeating the response", async () => {
    mockedAxios.mockResolvedValueOnce(reply(200, { other: "secret-looking-value" }));

    const result = await new ApiCall(monitor()).execute();

    expect(result.status).toBe("DOWN");
    expect(result.error_message).toBe("Step 1 (login): could not extract {{token}}: not found");
    expect(result.error_message).not.toContain("secret-looking-value");
    expect(mockedAxios).toHaveBeenCalledTimes(1);
  });

  it("records a step that times out as a timeout", async () => {
    mockedAxios.mockRejectedValueOnce({ code: "ECONNABORTED", message: "timeout of 10000ms exceeded" });

    const result = await new ApiCall(monitor()).execute();

    expect(result).toMatchObject({
      status: "DOWN",
      type: "TIMEOUT",
      error_message: "Step 1 (login): request timed out",
    });
  });

  it("hands the monitored request's own status and latency to the eval", async () => {
    mockedAxios.mockResolvedValueOnce(reply(200, { access_token: "t" })).mockResolvedValueOnce(reply(503, "down"));

    const result = await new ApiCall(monitor()).execute();

    expect(result.status).toBe("DOWN");
  });

  describe("secrets", () => {
    const saved = process.env.FLOW_API_KEY;
    afterEach(() => {
      if (saved === undefined) delete process.env.FLOW_API_KEY;
      else process.env.FLOW_API_KEY = saved;
    });

    it("substitutes $SECRET in a step", async () => {
      process.env.FLOW_API_KEY = "k-123";
      mockedAxios.mockResolvedValueOnce(reply(200, { access_token: "t" })).mockResolvedValueOnce(reply(200));

      await new ApiCall(
        monitor({ steps: [{ ...login, headers: [{ key: "X-Key", value: "$FLOW_API_KEY" }] }] }),
      ).execute();

      expect(callOf(0).options.headers["X-Key"]).toBe("k-123");
    });

    it("never expands a secret out of an extracted value", async () => {
      process.env.FLOW_API_KEY = "k-123";
      mockedAxios
        .mockResolvedValueOnce(reply(200, { access_token: "$FLOW_API_KEY" }))
        .mockResolvedValueOnce(reply(200));

      await new ApiCall(
        monitor({
          headers: [
            { key: "Authorization", value: "Bearer {{token}}" },
            { key: "X-Key", value: "$FLOW_API_KEY" },
          ],
        }),
      ).execute();

      expect(callOf(1).options.headers.Authorization).toBe("Bearer $FLOW_API_KEY");
      expect(callOf(1).options.headers["X-Key"]).toBe("k-123");
    });

    it("refuses a step that would send a secret over plain http, naming the step", async () => {
      process.env.FLOW_API_KEY = "k-123";

      const result = await new ApiCall(
        monitor({
          steps: [{ ...login, url: "http://auth.internal/token", headers: [{ key: "X-Key", value: "$FLOW_API_KEY" }] }],
        }),
      ).execute();

      expect(result.status).toBe("DOWN");
      expect(result.error_message).toMatch(/^Step 1 \(login\): Refusing to send a secret over this URL in clear text/);
      expect(mockedAxios).not.toHaveBeenCalled();
    });

    it("refuses to send an extracted value over plain http", async () => {
      mockedAxios.mockResolvedValueOnce(reply(200, { access_token: "tok-1" }));

      const result = await new ApiCall(monitor({ url: "http://api.internal/{{token}}" })).execute();

      expect(result.error_message).toMatch(/^Refusing to send a secret over this URL in clear text/);
      expect(mockedAxios).toHaveBeenCalledTimes(1);
    });

    it("lets the same flow over plain http when the monitor allows it", async () => {
      mockedAxios.mockResolvedValueOnce(reply(200, { access_token: "tok-1" })).mockResolvedValueOnce(reply(200));

      const result = await new ApiCall(
        monitor({ url: "http://api.internal/{{token}}", allowPlaintextSecrets: true }),
      ).execute();

      expect(result.status).toBe("UP");
    });
  });

  it("records config that cannot run as an error without sending anything", async () => {
    const result = await new ApiCall(
      monitor({ steps: [{ name: "a", method: "GET", url: "https://x/{{token}}" }] }),
    ).execute();

    expect(result).toMatchObject({
      status: "DOWN",
      type: "ERROR",
      error_message: "Step 1 uses {{token}}, which no earlier step extracts",
    });
    expect(mockedAxios).not.toHaveBeenCalled();
  });

  it("leaves a {{token}} alone when no step defines it", async () => {
    mockedAxios.mockResolvedValueOnce(reply(200));

    await new ApiCall(
      monitor({ steps: undefined, url: "https://api.example.com/x", body: '{"a":"{{token}}"}' }),
    ).execute();

    expect(callOf(0).options.data).toBe('{"a":"{{token}}"}');
    expect(mockedAxios).toHaveBeenCalledTimes(1);
  });
});

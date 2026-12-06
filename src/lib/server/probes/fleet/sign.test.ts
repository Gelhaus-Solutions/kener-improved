import { describe, it, expect } from "vitest";
import { MAX_SKEW_SECONDS, signRequest, signResponse, verifyRequest, verifyResponse } from "./sign.js";

const SECRET = "fleet-test-secret";
const NOW = 1_800_000_000;

describe("request signing", () => {
  it("accepts a request signed with the same secret", async () => {
    const signature = await signRequest(SECRET, NOW, '{"a":1}');
    const result = await verifyRequest(SECRET, { timestamp: String(NOW), signature, body: '{"a":1}', nowSeconds: NOW });
    expect(result).toEqual({ ok: true });
  });

  it("refuses a different secret", async () => {
    const signature = await signRequest("another-secret", NOW, "{}");
    const result = await verifyRequest(SECRET, { timestamp: String(NOW), signature, body: "{}", nowSeconds: NOW });
    expect(result).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("refuses a body changed after signing", async () => {
    const signature = await signRequest(SECRET, NOW, '{"a":1}');
    const result = await verifyRequest(SECRET, { timestamp: String(NOW), signature, body: '{"a":2}', nowSeconds: NOW });
    expect(result).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("refuses a timestamp changed after signing", async () => {
    const signature = await signRequest(SECRET, NOW, "{}");
    const result = await verifyRequest(SECRET, { timestamp: String(NOW + 1), signature, body: "{}", nowSeconds: NOW });
    expect(result).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("refuses a request outside the skew window in either direction", async () => {
    const old = NOW - MAX_SKEW_SECONDS - 1;
    const early = NOW + MAX_SKEW_SECONDS + 1;
    for (const ts of [old, early]) {
      const signature = await signRequest(SECRET, ts, "{}");
      const result = await verifyRequest(SECRET, { timestamp: String(ts), signature, body: "{}", nowSeconds: NOW });
      expect(result).toEqual({ ok: false, reason: "stale" });
    }
  });

  it("accepts a request at the edge of the window", async () => {
    const ts = NOW - MAX_SKEW_SECONDS;
    const signature = await signRequest(SECRET, ts, "{}");
    const result = await verifyRequest(SECRET, { timestamp: String(ts), signature, body: "{}", nowSeconds: NOW });
    expect(result.ok).toBe(true);
  });

  it("treats absent or malformed inputs as missing, not as an exception", async () => {
    const signature = await signRequest(SECRET, NOW, "{}");
    const base = { timestamp: String(NOW), signature, body: "{}", nowSeconds: NOW };
    expect(await verifyRequest(SECRET, { ...base, timestamp: null })).toEqual({ ok: false, reason: "missing" });
    expect(await verifyRequest(SECRET, { ...base, signature: null })).toEqual({ ok: false, reason: "missing" });
    expect(await verifyRequest(SECRET, { ...base, timestamp: "abc" })).toEqual({ ok: false, reason: "missing" });
    expect(await verifyRequest("", base)).toEqual({ ok: false, reason: "missing" });
    expect(await verifyRequest(SECRET, { ...base, signature: "not-hex" })).toEqual({
      ok: false,
      reason: "bad_signature",
    });
    expect(await verifyRequest(SECRET, { ...base, signature: "abc" })).toEqual({ ok: false, reason: "bad_signature" });
  });
});

describe("response signing", () => {
  it("verifies a response bound to its request", async () => {
    const requestSignature = await signRequest(SECRET, NOW, "{}");
    const signature = await signResponse(SECRET, NOW, requestSignature, '{"ok":true}');
    expect(
      await verifyResponse(SECRET, { timestamp: String(NOW), signature, requestSignature, body: '{"ok":true}' }),
    ).toBe(true);
  });

  it("refuses a response replayed against another request", async () => {
    const first = await signRequest(SECRET, NOW, "{}");
    const second = await signRequest(SECRET, NOW + 1, "{}");
    const signature = await signResponse(SECRET, NOW, first, "{}");
    expect(
      await verifyResponse(SECRET, { timestamp: String(NOW), signature, requestSignature: second, body: "{}" }),
    ).toBe(false);
  });

  it("refuses a request signature presented as a response signature", async () => {
    const requestSignature = await signRequest(SECRET, NOW, "{}");
    expect(
      await verifyResponse(SECRET, {
        timestamp: String(NOW),
        signature: requestSignature,
        requestSignature,
        body: "{}",
      }),
    ).toBe(false);
  });

  it("refuses a changed body", async () => {
    const requestSignature = await signRequest(SECRET, NOW, "{}");
    const signature = await signResponse(SECRET, NOW, requestSignature, '{"a":1}');
    expect(await verifyResponse(SECRET, { timestamp: String(NOW), signature, requestSignature, body: '{"a":2}' })).toBe(
      false,
    );
  });
});

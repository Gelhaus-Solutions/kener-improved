import { beforeEach, describe, expect, it, vi } from "vitest";
import GC from "../../global-constants.js";
import DNSResolver from "../dns.js";
import DnsCall from "./dnsCall";
import { validateRecordLocally } from "../dnssec/index.js";
import type { DnsMonitor } from "../types/monitor";

vi.mock("../dns.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../dns.js")>();
  const Resolver = vi.fn();
  Resolver.prototype.getRecord = vi.fn();
  return { ...original, default: Resolver };
});

vi.mock("../dnssec/index.js", () => ({ validateRecordLocally: vi.fn() }));

const proto = DNSResolver.prototype as unknown as { getRecord: ReturnType<typeof vi.fn> };
const validateLocally = vi.mocked(validateRecordLocally);

function makeMonitor(overrides: Partial<DnsMonitor["type_data"]> = {}): DnsMonitor {
  return {
    tag: "dns-test",
    type_data: {
      nameServer: "",
      host: "example.com",
      lookupRecord: "A",
      matchType: "ANY",
      values: ["192.0.2.1"],
      ...overrides,
    },
  };
}

const records = { A: [{ name: "example.com", type: "A", ttl: 60, data: "192.0.2.1" }] };

beforeEach(() => {
  proto.getRecord.mockReset();
  validateLocally.mockReset();
});

const secure = { secure: true, links: [], answers: [] };

describe("DnsCall without DNSSEC validation", () => {
  it("does not validate the chain", async () => {
    proto.getRecord.mockResolvedValue(records);
    const result = await new DnsCall(makeMonitor()).execute();
    expect(result.status).toBe(GC.UP);
    expect(validateLocally).not.toHaveBeenCalled();
  });
});

describe("DnsCall with validateDnssec", () => {
  it("is UP when the chain validates and the values match", async () => {
    validateLocally.mockResolvedValue({ validation: secure, records });
    const result = await new DnsCall(makeMonitor({ validateDnssec: true })).execute();
    expect(result.status).toBe(GC.UP);
    expect(proto.getRecord).not.toHaveBeenCalled();
  });

  it("is DOWN on a value mismatch even when the chain validates", async () => {
    validateLocally.mockResolvedValue({ validation: secure, records });
    const result = await new DnsCall(makeMonitor({ validateDnssec: true, values: ["192.0.2.9"] })).execute();
    expect(result.status).toBe(GC.DOWN);
    expect(result.error_message).toContain("mismatch");
  });

  it.each([
    ["bogus", "the signature on example.com. A by key 2371 does not verify"],
    ["unsigned", "example.com. has no DS record in its parent: the zone is not signed"],
    ["expired", "the signature on example.com. A (key 2371) expired at 2026-12-01T00:00:00.000Z"],
    ["unsupported", "example.com. is only vouched for with DSA"],
    ["resolver", "query for com. DNSKEY failed: no answer from 8.8.8.8:53 within 3000 ms"],
  ])("is DOWN with the validator's reason when the chain is %s", async (failure, reason) => {
    validateLocally.mockResolvedValue({
      validation: { secure: false, failure, reason, links: [], answers: [] },
      records: {},
    } as never);
    const result = await new DnsCall(makeMonitor({ validateDnssec: true })).execute();
    expect(result.status).toBe(GC.DOWN);
    expect(result.error_message).toBe(`DNSSEC check failed for example.com (A): ${reason}`);
  });

  it("passes the resolver and transport settings to the validator", async () => {
    validateLocally.mockResolvedValue({ validation: secure, records });
    await new DnsCall(
      makeMonitor({
        validateDnssec: true,
        nameServer: " 1.1.1.1 ",
        transport: "TLS",
        tlsPort: 853,
        tlsServername: "cloudflare-dns.com",
        allowSelfSignedCert: false,
      }),
    ).execute();
    expect(validateLocally).toHaveBeenCalledWith("example.com", "A", {
      nameServer: "1.1.1.1",
      transport: "TLS",
      tlsPort: 853,
      tlsServername: "cloudflare-dns.com",
      allowSelfSignedCert: false,
    });
  });

  it("is DOWN when the validator throws", async () => {
    validateLocally.mockRejectedValue(new Error("Name server is required for DNS-over-TLS queries"));
    const result = await new DnsCall(makeMonitor({ validateDnssec: true, transport: "TLS" })).execute();
    expect(result.status).toBe(GC.DOWN);
    expect(result.error_message).toContain("Name server is required");
  });
});

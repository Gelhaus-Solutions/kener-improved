import { beforeEach, describe, expect, it, vi } from "vitest";
import GC from "../../global-constants.js";
import DNSResolver from "../dns.js";
import DnsCall from "./dnsCall";
import type { DnsMonitor } from "../types/monitor";

vi.mock("../dns.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../dns.js")>();
  const Resolver = vi.fn();
  Resolver.prototype.getRecord = vi.fn();
  Resolver.prototype.getRecordWithDnssec = vi.fn();
  return { ...original, default: Resolver };
});

const proto = DNSResolver.prototype as unknown as {
  getRecord: ReturnType<typeof vi.fn>;
  getRecordWithDnssec: ReturnType<typeof vi.fn>;
};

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
  proto.getRecordWithDnssec.mockReset();
});

describe("DnsCall without DNSSEC validation", () => {
  it("does not ask for DNSSEC state", async () => {
    proto.getRecord.mockResolvedValue(records);
    const result = await new DnsCall(makeMonitor()).execute();
    expect(result.status).toBe(GC.UP);
    expect(proto.getRecordWithDnssec).not.toHaveBeenCalled();
  });
});

describe("DnsCall with validateDnssec", () => {
  it("is UP when the resolver validated and the values match", async () => {
    proto.getRecordWithDnssec.mockResolvedValue({ records, dnssec: { status: "validated", rcode: 0 } });
    const result = await new DnsCall(makeMonitor({ validateDnssec: true })).execute();
    expect(result.status).toBe(GC.UP);
    expect(proto.getRecord).not.toHaveBeenCalled();
  });

  it("is DOWN on a value mismatch even when validated", async () => {
    proto.getRecordWithDnssec.mockResolvedValue({ records, dnssec: { status: "validated", rcode: 0 } });
    const result = await new DnsCall(makeMonitor({ validateDnssec: true, values: ["192.0.2.9"] })).execute();
    expect(result.status).toBe(GC.DOWN);
    expect(result.error_message).toContain("mismatch");
  });

  it.each([
    ["bogus", "validation failed"],
    ["unsigned", "not DNSSEC-signed"],
    ["unvalidated", "did not validate"],
    ["servfail", "SERVFAIL"],
    ["truncated", "truncated"],
  ])("is DOWN with a clear reason when the state is %s", async (status, fragment) => {
    proto.getRecordWithDnssec.mockResolvedValue({ records, dnssec: { status, rcode: 0 } });
    const result = await new DnsCall(makeMonitor({ validateDnssec: true })).execute();
    expect(result.status).toBe(GC.DOWN);
    expect(result.error_message).toContain("DNSSEC check failed for example.com (A)");
    expect(result.error_message).toContain(fragment);
  });

  it("passes the transport options to the resolver", async () => {
    proto.getRecordWithDnssec.mockResolvedValue({ records, dnssec: { status: "validated", rcode: 0 } });
    await new DnsCall(
      makeMonitor({
        validateDnssec: true,
        nameServer: "1.1.1.1",
        transport: "TLS",
        tlsServername: "cloudflare-dns.com",
      }),
    ).execute();
    expect(proto.getRecordWithDnssec).toHaveBeenCalledWith(
      "example.com",
      "A",
      expect.objectContaining({ transport: "TLS", nameserverOverride: "1.1.1.1", tlsServername: "cloudflare-dns.com" }),
    );
  });

  it("is DOWN when the query itself fails", async () => {
    proto.getRecordWithDnssec.mockRejectedValue(new Error("timed out"));
    const result = await new DnsCall(makeMonitor({ validateDnssec: true })).execute();
    expect(result.status).toBe(GC.DOWN);
    expect(result.error_message).toContain("timed out");
  });
});

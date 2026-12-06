import { describe, expect, it, vi } from "vitest";
import DNSResolver, { applyDnssecFlags, assessDnssec, describeDnssecFailure, readResponseFlags } from "./dns";

type Flags = { ad: boolean; tc: boolean; rcode: number };

function response(flags: Partial<Flags> = {}, answerTypes: number[] = [1]) {
  return {
    answers: answerTypes.map((type) => ({ name: "example.com", ttl: 60, type, address: "192.0.2.1" })),
    flags: { ad: false, tc: false, rcode: 0, ...flags },
  };
}

describe("readResponseFlags", () => {
  it("reads AD, TC and RCODE from the header bytes", () => {
    const header = Buffer.alloc(12);
    header[2] = 0x82; // QR + TC
    header[3] = 0xa2; // RA + AD + RCODE 2
    expect(readResponseFlags(header)).toEqual({ ad: true, tc: true, rcode: 2 });
  });

  it("does not read CD or Z as AD", () => {
    const header = Buffer.alloc(12);
    header[3] = 0x50; // Z + CD
    expect(readResponseFlags(header).ad).toBe(false);
  });

  it("rejects a message shorter than a header", () => {
    expect(() => readResponseFlags(Buffer.alloc(2))).toThrow();
  });
});

describe("applyDnssecFlags", () => {
  const query = new DNSResolver().createQuery("example.com", "A").toBuffer();

  it("leaves the query untouched without options", () => {
    expect(applyDnssecFlags(query, {}).equals(query)).toBe(true);
  });

  it("appends an OPT record with the DO bit and counts it", () => {
    const out = applyDnssecFlags(query, { dnssec: true });
    expect(out.readUInt16BE(10)).toBe(query.readUInt16BE(10) + 1);
    const opt = out.subarray(query.length);
    expect(opt.length).toBe(11);
    expect(opt.readUInt16BE(1)).toBe(41);
    expect(opt.readUInt16BE(7)).toBe(0x8000);
  });

  it("sets CD without adding an OPT record", () => {
    const out = applyDnssecFlags(query, { checkingDisabled: true });
    expect(out.length).toBe(query.length);
    expect(out[3] & 0x10).toBe(0x10);
  });

  it("does not modify the input buffer", () => {
    const copy = Buffer.from(query);
    applyDnssecFlags(query, { dnssec: true, checkingDisabled: true });
    expect(query.equals(copy)).toBe(true);
  });
});

describe("assessDnssec", () => {
  it("is validated when AD is set", () => {
    expect(assessDnssec(response({ ad: true })).status).toBe("validated");
  });

  it("is unvalidated when signatures are present but AD is not", () => {
    expect(assessDnssec(response({}, [1, 46])).status).toBe("unvalidated");
  });

  it("is unsigned when there are no signatures and no AD", () => {
    expect(assessDnssec(response()).status).toBe("unsigned");
  });

  it("is bogus when SERVFAIL turns into an answer with checking disabled", () => {
    expect(assessDnssec(response({ rcode: 2 }, []), response()).status).toBe("bogus");
  });

  it("is a plain servfail when checking disabled fails too", () => {
    expect(assessDnssec(response({ rcode: 2 }, []), response({ rcode: 2 }, [])).status).toBe("servfail");
  });

  it("is a plain servfail without a retry", () => {
    expect(assessDnssec(response({ rcode: 2 }, [])).status).toBe("servfail");
  });

  it("reports truncation before anything else", () => {
    expect(assessDnssec(response({ tc: true, ad: true })).status).toBe("truncated");
  });
});

describe("describeDnssecFailure", () => {
  it("names a distinct reason for every failure", () => {
    const reasons = (["bogus", "servfail", "truncated", "unvalidated", "unsigned"] as const).map(describeDnssecFailure);
    expect(new Set(reasons).size).toBe(5);
    reasons.forEach((r) => expect(r.length).toBeGreaterThan(0));
  });
});

describe("DNSResolver.getRecordWithDnssec", () => {
  function resolverWith(responses: ReturnType<typeof response>[]) {
    const resolver = new DNSResolver();
    const query = vi.spyOn(resolver, "query");
    for (const r of responses) query.mockResolvedValueOnce(r as never);
    return { resolver, query };
  }

  it("queries the default validating resolver directly with the DO bit", async () => {
    const { resolver, query } = resolverWith([response({ ad: true })]);
    const result = await resolver.getRecordWithDnssec("example.com", "A");
    expect(result.dnssec.status).toBe("validated");
    expect(result.records.A[0].data).toBe("192.0.2.1");
    expect(query).toHaveBeenCalledWith("example.com", "A", undefined, { dnssec: true });
  });

  it("uses the configured name server", async () => {
    const { resolver, query } = resolverWith([response({ ad: true })]);
    await resolver.getRecordWithDnssec("example.com", "A", { nameserverOverride: "1.1.1.1" });
    expect(query).toHaveBeenCalledWith("example.com", "A", "1.1.1.1", { dnssec: true });
  });

  it("repeats a SERVFAIL with CD set and reports bogus", async () => {
    const { resolver, query } = resolverWith([response({ rcode: 2 }, []), response()]);
    const result = await resolver.getRecordWithDnssec("broken.example.com", "A");
    expect(result.dnssec.status).toBe("bogus");
    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenLastCalledWith("broken.example.com", "A", undefined, {
      dnssec: true,
      checkingDisabled: true,
    });
  });

  it("does not retry when the answer is not SERVFAIL", async () => {
    const { resolver, query } = resolverWith([response()]);
    const result = await resolver.getRecordWithDnssec("example.com", "A");
    expect(result.dnssec.status).toBe("unsigned");
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("requires a name server for DNS-over-TLS", async () => {
    const resolver = new DNSResolver();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(resolver.getRecordWithDnssec("example.com", "A", { transport: "TLS" })).rejects.toThrow(
      /Name server is required/,
    );
  });

  it("asks over TLS with the DO bit", async () => {
    const resolver = new DNSResolver();
    const tls = vi.spyOn(resolver, "queryOverTls").mockResolvedValueOnce(response({ ad: true }) as never);
    const result = await resolver.getRecordWithDnssec("example.com", "A", {
      transport: "TLS",
      nameserverOverride: "1.1.1.1",
      tlsServername: "cloudflare-dns.com",
    });
    expect(result.dnssec.status).toBe("validated");
    expect(tls.mock.calls[0][4]).toEqual({ dnssec: true });
  });
});

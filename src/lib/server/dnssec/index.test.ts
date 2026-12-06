import { beforeEach, describe, expect, it, vi } from "vitest";
import recorded from "./fixtures/recorded-chains.json";
import { createQuerier } from "./transport";
import { validateRecordLocally } from "./index";
import { canonicalName, type DnsMessage } from "./wire";

vi.mock("./transport", () => ({ createQuerier: vi.fn() }));

type RecordedMessage = { rcode: number; answers: { name: string; type: number; ttl: number; rdata: string }[] };
const fixture = recorded as unknown as { capturedAt: number; cases: Record<string, Record<string, RecordedMessage>> };

function replay(name: string) {
  const responses = new Map(
    Object.entries(fixture.cases[name]).map(([key, value]) => {
      const [qname, type] = key.split("|");
      return [`${canonicalName(qname)}|${type}`, value];
    }),
  );
  return async (qname: string, type: number): Promise<DnsMessage> => {
    const stored = responses.get(`${canonicalName(qname)}|${type}`)!;
    return {
      id: 0,
      tc: false,
      ad: false,
      cd: true,
      rcode: stored.rcode,
      question: undefined,
      answers: stored.answers.map((r) => ({ ...r, class: 1, rdata: Buffer.from(r.rdata, "hex") })),
      authority: [],
    };
  };
}

const createQuerierMock = vi.mocked(createQuerier);

beforeEach(() => {
  createQuerierMock.mockReset();
});

describe("validateRecordLocally", () => {
  it("returns the validated records in the monitor's shape", async () => {
    const result = await validateRecordLocally("example.com", "A", {
      querier: replay("example.com"),
      now: fixture.capturedAt,
    });
    expect(result.validation.secure).toBe(true);
    expect(result.records.A.length).toBeGreaterThan(0);
    for (const r of result.records.A) {
      expect(r).toMatchObject({ name: "example.com", type: "A" });
      expect(r.data).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    }
  });

  it("returns no records when the chain does not validate", async () => {
    const result = await validateRecordLocally("dnssec-failed.org", "A", {
      querier: replay("dnssec-failed.org"),
      now: fixture.capturedAt,
    });
    expect(result.validation.failure).toBe("bogus");
    expect(result.records).toEqual({});
  });

  it("asks the default resolver over UDP when no name server is set", async () => {
    createQuerierMock.mockReturnValue(replay("example.com"));
    await validateRecordLocally("example.com", "A", { nameServer: " ", now: fixture.capturedAt });
    expect(createQuerierMock).toHaveBeenCalledWith(expect.objectContaining({ nameserver: "8.8.8.8", port: undefined }));
  });

  it("passes the DNS-over-TLS settings through", async () => {
    createQuerierMock.mockReturnValue(replay("example.com"));
    await validateRecordLocally("example.com", "A", {
      nameServer: "1.1.1.1",
      transport: "TLS",
      tlsPort: 8853,
      tlsServername: "cloudflare-dns.com",
      now: fixture.capturedAt,
    });
    expect(createQuerierMock).toHaveBeenCalledWith(
      expect.objectContaining({
        nameserver: "1.1.1.1",
        transport: "TLS",
        port: 8853,
        tlsServername: "cloudflare-dns.com",
      }),
    );
  });

  it("requires a name server for DNS-over-TLS and a known record type", async () => {
    await expect(validateRecordLocally("example.com", "A", { transport: "TLS" })).rejects.toThrow(
      /Name server is required/,
    );
    await expect(validateRecordLocally("example.com", "BOGUS")).rejects.toThrow(/unknown record type/);
  });
});

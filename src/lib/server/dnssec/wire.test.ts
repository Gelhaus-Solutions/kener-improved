import { describe, expect, it } from "vitest";
import dns2 from "dns2";
import {
  TYPE,
  buildQuery,
  canonicalName,
  encodeName,
  isAtOrBelow,
  parentOf,
  parseMessage,
  parseRrsig,
  rdataToText,
  readName,
} from "./wire";

function header(id: number, flags: number, counts: [number, number, number, number]): Buffer {
  const h = Buffer.alloc(12);
  h.writeUInt16BE(id, 0);
  h.writeUInt16BE(flags, 2);
  counts.forEach((c, i) => h.writeUInt16BE(c, 4 + i * 2));
  return h;
}

function rr(owner: Buffer, type: number, ttl: number, rdata: Buffer): Buffer {
  const fixed = Buffer.alloc(10);
  fixed.writeUInt16BE(type, 0);
  fixed.writeUInt16BE(1, 2);
  fixed.writeUInt32BE(ttl, 4);
  fixed.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([owner, fixed, rdata]);
}

const POINTER_TO_QNAME = Buffer.from([0xc0, 12]);

describe("names", () => {
  it("canonicalises case and the trailing dot", () => {
    expect(canonicalName("WWW.Example.com")).toBe("www.example.com.");
    expect(canonicalName("")).toBe(".");
    expect(parentOf("www.example.com")).toBe("example.com.");
    expect(parentOf("com.")).toBe(".");
    expect(parentOf(".")).toBeUndefined();
  });

  it("tells a name below a zone from one that only ends alike", () => {
    expect(isAtOrBelow("a.example.com", "example.com")).toBe(true);
    expect(isAtOrBelow("example.com", "example.com.")).toBe(true);
    expect(isAtOrBelow("badexample.com", "example.com")).toBe(false);
    expect(isAtOrBelow("anything", ".")).toBe(true);
  });

  it("encodes lowercase wire names and refuses bad labels", () => {
    expect(encodeName("A.b").equals(Buffer.from([1, 0x61, 1, 0x62, 0]))).toBe(true);
    expect(encodeName(".").equals(Buffer.from([0]))).toBe(true);
    expect(() => encodeName("a..b")).toThrow();
    expect(() => encodeName(`${"x".repeat(64)}.com`)).toThrow();
  });

  it("rejects a compression loop", () => {
    const message = Buffer.concat([header(1, 0, [0, 0, 0, 0]), Buffer.from([0xc0, 12])]);
    expect(() => readName(message, 12)).toThrow(/loop/);
  });
});

describe("buildQuery", () => {
  it("sets RD, DO and, when asked, CD", () => {
    const query = buildQuery("example.com", TYPE.DNSKEY, 0x1234, { checkingDisabled: true });
    expect(query.readUInt16BE(0)).toBe(0x1234);
    expect(query[2] & 0x01).toBe(1);
    expect(query[3] & 0x10).toBe(0x10);
    expect(query.readUInt16BE(10)).toBe(1);
    const opt = query.subarray(query.length - 11);
    expect(opt.readUInt16BE(1)).toBe(TYPE.OPT);
    expect(opt.readUInt16BE(7)).toBe(0x8000);
    const parsed = (dns2.Packet as unknown as { parse: (b: Buffer) => unknown }).parse(query) as unknown as {
      questions: { name: string; type: number }[];
    };
    expect(parsed.questions[0]).toMatchObject({ name: "example.com", type: TYPE.DNSKEY });
  });

  it("leaves CD clear by default", () => {
    expect(buildQuery("example.com", TYPE.A, 1)[3] & 0x10).toBe(0);
  });
});

describe("parseMessage", () => {
  const question = Buffer.concat([encodeName("Example.COM"), Buffer.from([0, 5, 0, 1])]);

  it("expands and lowercases compressed names inside RDATA", () => {
    // CNAME to "WWW" + pointer to the question name; MX with a pointer exchange.
    const cname = Buffer.concat([Buffer.from([3, 0x57, 0x57, 0x57]), POINTER_TO_QNAME]);
    const mx = Buffer.concat([Buffer.from([0, 10]), POINTER_TO_QNAME]);
    const message = Buffer.concat([
      header(7, 0x81a0, [1, 2, 0, 0]),
      question,
      rr(POINTER_TO_QNAME, TYPE.CNAME, 300, cname),
      rr(POINTER_TO_QNAME, TYPE.MX, 300, mx),
    ]);
    const parsed = parseMessage(message);
    expect(parsed).toMatchObject({ id: 7, ad: true, tc: false, rcode: 0 });
    expect(parsed.question).toEqual({ name: "example.com.", type: TYPE.CNAME, class: 1 });
    expect(parsed.answers[0].name).toBe("example.com.");
    expect(parsed.answers[0].rdata.equals(encodeName("www.example.com"))).toBe(true);
    expect(parsed.answers[1].rdata.equals(Buffer.concat([Buffer.from([0, 10]), encodeName("example.com")]))).toBe(true);
  });

  it("keeps the RRSIG signer name canonical and the signature intact", () => {
    const fixed = Buffer.alloc(18);
    fixed.writeUInt16BE(TYPE.A, 0);
    fixed[2] = 13;
    fixed[3] = 2;
    fixed.writeUInt32BE(3600, 4);
    fixed.writeUInt32BE(2000, 8);
    fixed.writeUInt32BE(1000, 12);
    fixed.writeUInt16BE(4242, 16);
    const signature = Buffer.from("signature bytes");
    const rrsig = Buffer.concat([fixed, encodeName("EXAMPLE.com"), signature]);
    const message = Buffer.concat([
      header(1, 0x8100, [1, 1, 0, 0]),
      question,
      rr(POINTER_TO_QNAME, TYPE.RRSIG, 60, rrsig),
    ]);
    const sig = parseRrsig(parseMessage(message).answers[0].rdata);
    expect(sig).toMatchObject({
      typeCovered: TYPE.A,
      algorithm: 13,
      labels: 2,
      keyTag: 4242,
      signerName: "example.com.",
    });
    expect(sig.signature.equals(signature)).toBe(true);
    expect(sig.head.equals(Buffer.concat([fixed, encodeName("example.com")]))).toBe(true);
  });

  it("drops the OPT record and reads TC and the RCODE", () => {
    const opt = Buffer.from([0, 0, 41, 4, 208, 0, 0, 0x80, 0, 0, 0]);
    const parsed = parseMessage(Buffer.concat([header(2, 0x8282, [1, 0, 0, 1]), question, opt]));
    expect(parsed).toMatchObject({ tc: true, rcode: 2, answers: [], authority: [] });
  });

  it("rejects RDATA that runs past the message", () => {
    const bad = Buffer.concat([
      header(1, 0x8100, [1, 1, 0, 0]),
      question,
      rr(POINTER_TO_QNAME, TYPE.A, 1, Buffer.alloc(4)),
    ]);
    expect(() => parseMessage(bad.subarray(0, bad.length - 2))).toThrow();
    expect(() => parseMessage(Buffer.alloc(5))).toThrow();
  });
});

describe("rdataToText", () => {
  type Answer = { name: string; type: number; class: number; ttl: number; [key: string]: unknown };
  // dns2's own parse of the same answer: the form the unvalidated monitor compares.
  function both(answer: Answer) {
    const packet = new dns2.Packet();
    // @ts-expect-error dns2 types are incomplete
    packet.header.qr = 1;
    // @ts-expect-error dns2 types are incomplete
    packet.answers.push(answer);
    const raw = packet.toBuffer();
    const theirs = (
      (dns2.Packet as unknown as { parse: (b: Buffer) => unknown }).parse(raw) as unknown as {
        answers: Record<string, unknown>[];
      }
    ).answers[0];
    return { ours: rdataToText(parseMessage(raw).answers[0]), theirs };
  }

  it("matches dns2 for A and AAAA", () => {
    const a = both({ name: "example.com", type: TYPE.A, class: 1, ttl: 1, address: "192.0.2.1" });
    expect(a.ours).toBe(a.theirs.address);
    for (const address of ["2001:db8:0:0:0:0:0:1", "2606:4700:0:0:0:0:6810:84e5", "fe80:0:0:1:2:3:4:5"]) {
      const aaaa = both({ name: "example.com", type: 28, class: 1, ttl: 1, address });
      expect(aaaa.ours).toBe(aaaa.theirs.address);
    }
  });

  it("matches dns2 for TXT, and gives names for CNAME, NS and MX", () => {
    const txt = both({ name: "example.com", type: 16, class: 1, ttl: 1, data: ["v=spf1 ", "-all"] });
    expect(txt.ours).toBe(txt.theirs.data);
    const cname = both({ name: "example.com", type: TYPE.CNAME, class: 1, ttl: 1, domain: "Target.example.net" });
    expect(cname.ours).toBe("target.example.net.");
    const ns = both({ name: "example.com", type: TYPE.NS, class: 1, ttl: 1, ns: "ns1.example.net" });
    expect(ns.ours).toBe("ns1.example.net.");
    const mx = both({
      name: "example.com",
      type: TYPE.MX,
      class: 1,
      ttl: 1,
      exchange: "mail.example.com",
      priority: 5,
    });
    expect(mx.ours).toBe("mail.example.com.");
  });
});

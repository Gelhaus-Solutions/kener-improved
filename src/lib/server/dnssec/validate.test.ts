import { describe, expect, it } from "vitest";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import recorded from "./fixtures/recorded-chains.json";
import { dsDigest, keyTag } from "./crypto";
import { absoluteTime, signedData, validateChain, type Querier } from "./validate";
import { TYPE, canonicalName, encodeName, labelsOf, parseRrsig, type DnsMessage, type ResourceRecord } from "./wire";
import type { TrustAnchor } from "./trust-anchor";

const NOW = 1_800_000_000;
const DAY = 86_400;

// ---- a signed test hierarchy -------------------------------------------------

interface Key {
  privateKey: KeyObject;
  rdata: Buffer;
  tag: number;
  algorithm: number;
}

function makeKey(flags = 257, algorithm = 13): Key {
  const pair = algorithm === 15 ? generateKeyPairSync("ed25519") : generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = pair.publicKey.export({ format: "jwk" });
  const publicKey =
    algorithm === 15
      ? Buffer.from(jwk.x!, "base64url")
      : Buffer.concat([Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
  const head = Buffer.alloc(4);
  head.writeUInt16BE(flags, 0);
  head[2] = 3;
  head[3] = algorithm;
  const rdata = Buffer.concat([head, publicKey]);
  return { privateKey: pair.privateKey, rdata, tag: keyTag(rdata), algorithm };
}

function record(name: string, type: number, rdata: Buffer): ResourceRecord {
  return { name: canonicalName(name), type, class: 1, ttl: 300, rdata };
}

interface SignOptions {
  signer: string;
  key: Key;
  inception?: number;
  expiration?: number;
  labels?: number;
  keyTag?: number;
}

function rrsig(owner: string, type: number, records: ResourceRecord[], options: SignOptions): ResourceRecord {
  const fixed = Buffer.alloc(18);
  fixed.writeUInt16BE(type, 0);
  fixed[2] = options.key.algorithm;
  fixed[3] = options.labels ?? labelsOf(owner).length;
  fixed.writeUInt32BE(300, 4);
  fixed.writeUInt32BE((options.expiration ?? NOW + 30 * DAY) >>> 0, 8);
  fixed.writeUInt32BE((options.inception ?? NOW - DAY) >>> 0, 12);
  fixed.writeUInt16BE(options.keyTag ?? options.key.tag, 16);
  const unsigned = Buffer.concat([fixed, encodeName(options.signer)]);
  const data = signedData(parseRrsig(Buffer.concat([unsigned, Buffer.alloc(1)])), owner, type, records);
  const signature =
    options.key.algorithm === 15
      ? sign(null, data, options.key.privateKey)
      : sign("sha256", data, { key: options.key.privateKey, dsaEncoding: "ieee-p1363" });
  return record(owner, TYPE.RRSIG, Buffer.concat([unsigned, signature]));
}

function dsRdata(zone: string, key: Key, digestType = 2, algorithm = key.algorithm): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt16BE(key.tag, 0);
  head[2] = algorithm;
  head[3] = digestType;
  return Buffer.concat([head, dsDigest(zone, key.rdata, digestType)]);
}

type World = Map<string, DnsMessage>;

function answer(answers: ResourceRecord[], rcode = 0): DnsMessage {
  return { id: 0, tc: false, ad: false, cd: true, rcode, question: undefined, answers, authority: [] };
}

function put(world: World, name: string, type: number, answers: ResourceRecord[], rcode = 0) {
  world.set(`${canonicalName(name)}|${type}`, answer(answers, rcode));
}

function querier(world: World, asked: string[] = []): Querier {
  return async (name, type) => {
    asked.push(`${canonicalName(name)}|${type}`);
    return world.get(`${canonicalName(name)}|${type}`) ?? answer([], 3);
  };
}

/** Publishes a signed DNSKEY set for a zone: a KSK (in the DS) signs it, a ZSK signs the data. */
function publishZone(world: World, zone: string, ksk: Key, zsk: Key) {
  const keys = [record(zone, TYPE.DNSKEY, ksk.rdata), record(zone, TYPE.DNSKEY, zsk.rdata)];
  put(world, zone, TYPE.DNSKEY, [...keys, rrsig(zone, TYPE.DNSKEY, keys, { signer: zone, key: ksk })]);
}

function publishDs(world: World, zone: string, parent: string, parentZsk: Key, ds: Buffer[]) {
  const records = ds.map((d) => record(zone, TYPE.DS, d));
  put(world, zone, TYPE.DS, [...records, rrsig(zone, TYPE.DS, records, { signer: parent, key: parentZsk })]);
}

function publishA(
  world: World,
  owner: string,
  zone: string,
  zsk: Key,
  address: number[],
  extra: Partial<SignOptions> = {},
) {
  const records = [record(owner, TYPE.A, Buffer.from(address))];
  put(world, owner, TYPE.A, [...records, rrsig(owner, TYPE.A, records, { signer: zone, key: zsk, ...extra })]);
}

const keys = {
  rootKsk: makeKey(257),
  rootZsk: makeKey(256),
  tldKsk: makeKey(257),
  tldZsk: makeKey(256),
  zoneKsk: makeKey(257, 15),
  zoneZsk: makeKey(256, 15),
  otherKsk: makeKey(257),
  otherZsk: makeKey(256),
};

const anchors: TrustAnchor[] = [
  { keyTag: keys.rootKsk.tag, algorithm: 13, digestType: 2, digest: dsDigest(".", keys.rootKsk.rdata, 2) },
];

/** . -> test. -> example.test. and other.test., each with a KSK and a ZSK. */
function world(): World {
  const w: World = new Map();
  publishZone(w, ".", keys.rootKsk, keys.rootZsk);
  publishZone(w, "test.", keys.tldKsk, keys.tldZsk);
  publishZone(w, "example.test.", keys.zoneKsk, keys.zoneZsk);
  publishZone(w, "other.test.", keys.otherKsk, keys.otherZsk);
  publishDs(w, "test.", ".", keys.rootZsk, [dsRdata("test.", keys.tldKsk)]);
  publishDs(w, "example.test.", "test.", keys.tldZsk, [dsRdata("example.test.", keys.zoneKsk)]);
  publishDs(w, "other.test.", "test.", keys.tldZsk, [dsRdata("other.test.", keys.otherKsk)]);
  publishA(w, "www.example.test.", "example.test.", keys.zoneZsk, [192, 0, 2, 1]);
  return w;
}

const validate = (w: World, name = "www.example.test", type: number = TYPE.A, now = NOW) =>
  validateChain(name, type, querier(w), { now, trustAnchors: anchors });

// ---- the specs --------------------------------------------------------------

describe("validateChain on a signed hierarchy", () => {
  it("validates an answer from the trust anchor down and reports each link", async () => {
    const result = await validate(world());
    expect(result.secure).toBe(true);
    expect(result.failure).toBeUndefined();
    expect(result.answers.map((r) => [...r.rdata])).toEqual([[192, 0, 2, 1]]);
    expect(result.links.map((l) => [l.zone, l.trustedBy])).toEqual([
      [".", "anchor"],
      ["test.", "ds"],
      ["example.test.", "ds"],
    ]);
    expect(result.links[2]).toMatchObject({ keyTags: [keys.zoneKsk.tag], algorithms: ["ED25519"] });
    expect(result.signatureExpires).toBe(NOW + 30 * DAY);
  });

  it("reports the earliest expiry of any signature it relied on", async () => {
    const w = world();
    publishDs(w, "example.test.", "test.", keys.tldZsk, [dsRdata("example.test.", keys.zoneKsk)]);
    const ds = w.get("example.test.|43")!;
    const records = ds.answers.filter((r) => r.type === TYPE.DS);
    put(w, "example.test.", TYPE.DS, [
      ...records,
      rrsig("example.test.", TYPE.DS, records, { signer: "test.", key: keys.tldZsk, expiration: NOW + 2 * DAY }),
    ]);
    const result = await validate(w);
    expect(result.secure).toBe(true);
    expect(result.signatureExpires).toBe(NOW + 2 * DAY);
    expect(result.links.find((l) => l.zone === "example.test.")!.signatureExpires).toBe(NOW + 2 * DAY);
  });

  it("follows a CNAME into another zone and validates both", async () => {
    const w = world();
    const cname = [record("alias.example.test.", TYPE.CNAME, encodeName("host.other.test."))];
    const target = [record("host.other.test.", TYPE.A, Buffer.from([198, 51, 100, 7]))];
    put(w, "alias.example.test.", TYPE.A, [
      ...cname,
      rrsig("alias.example.test.", TYPE.CNAME, cname, { signer: "example.test.", key: keys.zoneZsk }),
      ...target,
      rrsig("host.other.test.", TYPE.A, target, { signer: "other.test.", key: keys.otherZsk }),
    ]);
    const result = await validate(w, "alias.example.test");
    expect(result.secure).toBe(true);
    expect(result.answers.map((r) => [...r.rdata])).toEqual([[198, 51, 100, 7]]);
    expect(result.links.map((l) => l.zone)).toEqual([".", "test.", "other.test."]);
  });

  it("accepts a wildcard-expanded answer signed for the wildcard owner", async () => {
    const w = world();
    const records = [record("anything.example.test.", TYPE.A, Buffer.from([192, 0, 2, 9]))];
    const sig = rrsig("*.example.test.", TYPE.A, [record("*.example.test.", TYPE.A, Buffer.from([192, 0, 2, 9]))], {
      signer: "example.test.",
      key: keys.zoneZsk,
      labels: 2,
    });
    put(w, "anything.example.test.", TYPE.A, [...records, { ...sig, name: "anything.example.test." }]);
    expect((await validate(w, "anything.example.test")).secure).toBe(true);
  });

  it("is bogus when the answer was changed after signing", async () => {
    const w = world();
    const message = w.get("www.example.test.|1")!;
    message.answers[0] = { ...message.answers[0], rdata: Buffer.from([203, 0, 113, 66]) };
    const result = await validate(w);
    expect(result).toMatchObject({ secure: false, failure: "bogus", answers: [] });
    expect(result.reason).toMatch(/www\.example\.test\. A by key \d+ does not verify/);
  });

  it("names an expired signature with its expiry time", async () => {
    const w = world();
    publishA(w, "www.example.test.", "example.test.", keys.zoneZsk, [192, 0, 2, 1], { expiration: NOW - DAY });
    const result = await validate(w);
    expect(result).toMatchObject({ secure: false, failure: "expired" });
    expect(result.reason).toContain(new Date((NOW - DAY) * 1000).toISOString());
  });

  it("refuses a signature that is not valid yet", async () => {
    const w = world();
    publishA(w, "www.example.test.", "example.test.", keys.zoneZsk, [192, 0, 2, 1], { inception: NOW + DAY });
    const result = await validate(w);
    expect(result.failure).toBe("expired");
    expect(result.reason).toMatch(/not valid until/);
  });

  it("is unsigned when the delegation has no DS", async () => {
    const w = world();
    w.set("example.test.|43", { ...answer([]), authority: [record("test.", TYPE.SOA, Buffer.alloc(22))] });
    const result = await validate(w);
    expect(result).toMatchObject({ secure: false, failure: "unsigned" });
    expect(result.reason).toMatch(/example\.test\. has no DS record/);
    expect(result.links.map((l) => l.zone)).toEqual([".", "test."]);
  });

  it("is unsigned when the answer carries no signature", async () => {
    const w = world();
    put(w, "www.example.test.", TYPE.A, [record("www.example.test.", TYPE.A, Buffer.from([192, 0, 2, 1]))]);
    const result = await validate(w);
    expect(result).toMatchObject({ secure: false, failure: "unsigned" });
    expect(result.reason).toMatch(/has no signature/);
  });

  it("is bogus when no DNSKEY matches the DS (a botched key rollover)", async () => {
    const w = world();
    publishDs(w, "example.test.", "test.", keys.tldZsk, [dsRdata("example.test.", makeKey(257, 15))]);
    const result = await validate(w);
    expect(result.failure).toBe("bogus");
    expect(result.reason).toMatch(/no DNSKEY of example\.test\. matches the DS in the parent/);
  });

  it("is bogus when the DNSKEY set is signed only by a key the DS does not name", async () => {
    const w = world();
    const records = [
      record("example.test.", TYPE.DNSKEY, keys.zoneKsk.rdata),
      record("example.test.", TYPE.DNSKEY, keys.zoneZsk.rdata),
    ];
    put(w, "example.test.", TYPE.DNSKEY, [
      ...records,
      rrsig("example.test.", TYPE.DNSKEY, records, { signer: "example.test.", key: keys.zoneZsk }),
    ]);
    const result = await validate(w);
    expect(result.failure).toBe("bogus");
    expect(result.reason).toMatch(
      /example\.test\. DNSKEY is signed by key \d+, which example\.test\. does not publish/,
    );
  });

  it("is bogus when the answer is signed by a key the zone does not publish", async () => {
    const w = world();
    publishA(w, "www.example.test.", "example.test.", makeKey(256, 15), [192, 0, 2, 1]);
    expect((await validate(w)).reason).toMatch(/does not publish/);
  });

  it("is bogus when a zone signs a name outside it", async () => {
    const w = world();
    publishA(w, "www.example.test.", "other.test.", keys.otherZsk, [192, 0, 2, 1]);
    const result = await validate(w);
    expect(result.failure).toBe("bogus");
    expect(result.reason).toMatch(/signed by other\.test\., which is not one of its zones/);
  });

  it("is bogus when a DS set is signed by the zone itself", async () => {
    const w = world();
    publishDs(w, "example.test.", "example.test.", keys.zoneZsk, [dsRdata("example.test.", keys.zoneKsk)]);
    expect((await validate(w)).reason).toMatch(/which is not a parent zone/);
  });

  it("is bogus when the root key does not match the trust anchor", async () => {
    const other = makeKey(257);
    const result = await validateChain("www.example.test", TYPE.A, querier(world()), {
      now: NOW,
      trustAnchors: [{ keyTag: other.tag, algorithm: 13, digestType: 2, digest: dsDigest(".", other.rdata, 2) }],
    });
    expect(result.failure).toBe("bogus");
    expect(result.reason).toMatch(/matches the root trust anchor/);
    expect(result.links).toEqual([]);
  });

  it("is unsupported when the parent vouches only with algorithms it cannot check", async () => {
    const w = world();
    publishDs(w, "example.test.", "test.", keys.tldZsk, [dsRdata("example.test.", keys.zoneKsk, 2, 3)]);
    const result = await validate(w);
    expect(result.failure).toBe("unsupported");
    expect(result.reason).toMatch(/DSA/);
  });

  it("reports resolver failures, NXDOMAIN and missing data as resolver failures", async () => {
    const servfail = world();
    put(servfail, "test.", TYPE.DNSKEY, [], 2);
    expect(await validate(servfail)).toMatchObject({ failure: "resolver", reason: expect.stringMatching(/RCODE 2/) });

    expect((await validate(world(), "missing.example.test")).reason).toMatch(/does not exist/);

    const nodata = world();
    put(nodata, "www.example.test.", TYPE.A, []);
    expect((await validate(nodata)).reason).toMatch(/has no A record/);

    const failing: Querier = async () => {
      throw new Error("no answer within 3000 ms");
    };
    expect(await validateChain("www.example.test", TYPE.A, failing, { now: NOW, trustAnchors: anchors })).toMatchObject(
      {
        failure: "resolver",
        reason: expect.stringMatching(/3000 ms/),
      },
    );
  });

  it("asks for each zone's keys only once", async () => {
    const w = world();
    const asked: string[] = [];
    await validateChain("www.example.test", TYPE.A, querier(w, asked), { now: NOW, trustAnchors: anchors });
    expect(asked.filter((q) => q.endsWith(`|${TYPE.DNSKEY}`)).sort()).toEqual([".|48", "example.test.|48", "test.|48"]);
  });
});

describe("absoluteTime", () => {
  it("reads RRSIG timestamps across the 32-bit wrap", () => {
    const now = 2 ** 32 - 10;
    expect(absoluteTime(5, now)).toBe(now + 15);
    expect(absoluteTime(2 ** 32 - 20, now)).toBe(now - 10);
  });
});

// ---- chains recorded from the real DNS ---------------------------------------

type RecordedMessage = { rcode: number; answers: { name: string; type: number; ttl: number; rdata: string }[] };
const fixture = recorded as unknown as { capturedAt: number; cases: Record<string, Record<string, RecordedMessage>> };

function recordedQuerier(name: string, mutate?: (m: DnsMessage, key: string) => void): Querier {
  const responses = fixture.cases[name];
  const byName = new Map(
    Object.entries(responses).map(([key, value]) => {
      const [qname, type] = key.split("|");
      return [`${canonicalName(qname)}|${type}`, value];
    }),
  );
  return async (qname, type) => {
    const key = `${canonicalName(qname)}|${type}`;
    const stored = byName.get(key);
    if (!stored) throw new Error(`not recorded: ${key}`);
    const message = answer(
      stored.answers.map((r) => ({
        name: r.name,
        type: r.type,
        class: 1,
        ttl: r.ttl,
        rdata: Buffer.from(r.rdata, "hex"),
      })),
      stored.rcode,
    );
    mutate?.(message, key);
    return message;
  };
}

describe("validateChain on recorded real chains", () => {
  const at = fixture.capturedAt;

  it("validates example.com (RSA root, ECDSA com. and example.com.) with the real root anchor", async () => {
    const result = await validateChain("example.com", TYPE.A, recordedQuerier("example.com"), { now: at });
    expect(result.secure).toBe(true);
    expect(result.links.map((l) => l.zone)).toEqual([".", "com.", "example.com."]);
    expect(result.links[0].keyTags).toContain(20326);
    expect(result.links[0].algorithms).toEqual(["RSASHA256"]);
    expect(result.signatureExpires!).toBeGreaterThan(at);
  });

  it("validates www.isc.org through RSA-signed org.", async () => {
    const result = await validateChain("www.isc.org", TYPE.A, recordedQuerier("www.isc.org"), { now: at });
    expect(result.secure).toBe(true);
    expect(result.links.map((l) => l.zone)).toEqual([".", "org.", "isc.org."]);
  });

  it("finds the deliberately broken dnssec-failed.org bogus", async () => {
    const result = await validateChain("dnssec-failed.org", TYPE.A, recordedQuerier("dnssec-failed.org"), { now: at });
    expect(result).toMatchObject({ secure: false, failure: "bogus" });
    expect(result.reason).toMatch(/no DNSKEY of dnssec-failed\.org\. matches the DS/);
  });

  it("finds the same answers expired two months later", async () => {
    const result = await validateChain("example.com", TYPE.A, recordedQuerier("example.com"), { now: at + 60 * DAY });
    expect(result.failure).toBe("expired");
  });

  it("finds a changed real address bogus", async () => {
    const query = recordedQuerier("example.com", (message, key) => {
      if (key === "example.com.|1") {
        const first = message.answers.findIndex((r) => r.type === TYPE.A);
        message.answers[first] = { ...message.answers[first], rdata: Buffer.from([203, 0, 113, 1]) };
      }
    });
    const result = await validateChain("example.com", TYPE.A, query, { now: at });
    expect(result.failure).toBe("bogus");
    expect(result.reason).toMatch(/does not verify/);
  });

  it("finds a changed root key set bogus", async () => {
    const query = recordedQuerier("example.com", (message, key) => {
      if (key === ".|48") message.answers = message.answers.filter((r, i) => r.type !== TYPE.DNSKEY || i !== 0);
    });
    expect((await validateChain("example.com", TYPE.A, query, { now: at })).failure).toBe("bogus");
  });
});

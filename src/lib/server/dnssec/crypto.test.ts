import { describe, expect, it } from "vitest";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { dsDigest, isSupportedAlgorithm, keyTag, verifySignature } from "./crypto";
import { ROOT_TRUST_ANCHORS } from "./trust-anchor";

// KSK-2017 as IANA publishes it in root-anchors.xml.
const KSK_2017 =
  "AwEAAaz/tAm8yTn4Mfeh5eyI96WSVexTBAvkMgJzkKTOiW1vkIbzxeF3+/4RgWOq7HrxRixHlFlExOLAJr5emLvN7SWXgnLh4+B5xQlNVz8Og8kvArMtNROxVQuCaSnIDdD5LKyWbRd2n9WGe2R8PzgCmr3EgVLrjyBxWezF0jLHwVN8efS3rCj/EWgvIWgb9tarpVUDK/b58Da+sqqls3eNbuv7pr+eoZG+SrDK6nWeL3c6H5Apxz7LjVc1uTIdsIXxuOLYA4/ilBmSVIzuDWfdRUfhHdY6+cn8HFRm+2hM8AnXGXws9555KrUB5qihylGa8subX2Nn6UwNR1AkUTV74bU=";

function dnskeyRdata(flags: number, algorithm: number, publicKey: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt16BE(flags, 0);
  head[2] = 3;
  head[3] = algorithm;
  return Buffer.concat([head, publicKey]);
}

function dnssecPublicKey(algorithm: number, key: KeyObject): Buffer {
  const jwk = key.export({ format: "jwk" });
  const b = (v?: string) => Buffer.from(v ?? "", "base64url");
  if (algorithm === 8 || algorithm === 10 || algorithm === 5) {
    const e = b(jwk.e);
    return Buffer.concat([Buffer.from([e.length]), e, b(jwk.n)]);
  }
  if (algorithm === 13 || algorithm === 14) return Buffer.concat([b(jwk.x), b(jwk.y)]);
  return b(jwk.x);
}

const GENERATORS: Record<number, () => { publicKey: KeyObject; privateKey: KeyObject }> = {
  8: () => generateKeyPairSync("rsa", { modulusLength: 1024 }),
  10: () => generateKeyPairSync("rsa", { modulusLength: 1024 }),
  13: () => generateKeyPairSync("ec", { namedCurve: "P-256" }),
  14: () => generateKeyPairSync("ec", { namedCurve: "P-384" }),
  15: () => generateKeyPairSync("ed25519"),
  16: () => generateKeyPairSync("ed448"),
};
const HASHES: Record<number, string | null> = {
  8: "sha256",
  10: "sha512",
  13: "sha256",
  14: "sha384",
  15: null,
  16: null,
};

describe("keyTag and dsDigest", () => {
  const rdata = dnskeyRdata(257, 8, Buffer.from(KSK_2017, "base64"));

  it("computes the root KSK-2017 key tag", () => {
    expect(keyTag(rdata)).toBe(20326);
  });

  it("computes the root trust anchor digest from the published key", () => {
    const anchor = ROOT_TRUST_ANCHORS.find((a) => a.keyTag === 20326)!;
    expect(dsDigest(".", rdata, 2).equals(anchor.digest)).toBe(true);
  });

  it("depends on the owner name, case-insensitively", () => {
    expect(dsDigest("Example.COM", rdata, 2).equals(dsDigest("example.com.", rdata, 2))).toBe(true);
    expect(dsDigest("example.com", rdata, 2).equals(dsDigest(".", rdata, 2))).toBe(false);
  });

  it("supports SHA-1, SHA-256 and SHA-384 digests and refuses others", () => {
    expect(dsDigest(".", rdata, 1).length).toBe(20);
    expect(dsDigest(".", rdata, 4).length).toBe(48);
    expect(() => dsDigest(".", rdata, 3)).toThrow(/digest type 3/);
  });
});

describe("verifySignature", () => {
  const data = Buffer.from("the signed data");

  for (const algorithm of [8, 10, 13, 14, 15, 16]) {
    it(`verifies algorithm ${algorithm} and rejects tampered data`, () => {
      const { publicKey, privateKey } = GENERATORS[algorithm]();
      const hash = HASHES[algorithm];
      const signature =
        algorithm === 13 || algorithm === 14
          ? sign(hash, data, { key: privateKey, dsaEncoding: "ieee-p1363" })
          : sign(hash, data, privateKey);
      const dnsKey = dnssecPublicKey(algorithm, publicKey);
      expect(verifySignature(algorithm, dnsKey, data, signature)).toBe(true);
      expect(verifySignature(algorithm, dnsKey, Buffer.from("other data"), signature)).toBe(false);
    });
  }

  it("reads an RSA exponent with the three-byte length form", () => {
    const { publicKey, privateKey } = GENERATORS[8]();
    const jwk = publicKey.export({ format: "jwk" });
    const e = Buffer.from(jwk.e!, "base64url");
    const longForm = Buffer.concat([Buffer.from([0, 0, e.length]), e, Buffer.from(jwk.n!, "base64url")]);
    expect(verifySignature(8, longForm, data, sign("sha256", data, privateKey))).toBe(true);
  });

  it("returns false for a malformed key instead of throwing", () => {
    expect(verifySignature(13, Buffer.alloc(10), data, Buffer.alloc(64))).toBe(false);
    expect(verifySignature(15, Buffer.alloc(31), data, Buffer.alloc(64))).toBe(false);
  });

  it("refuses algorithms it cannot check", () => {
    expect(isSupportedAlgorithm(3)).toBe(false);
    expect(isSupportedAlgorithm(12)).toBe(false);
    expect(() => verifySignature(3, Buffer.alloc(10), data, Buffer.alloc(10))).toThrow(/DSA/);
  });
});

/**
 * DNSSEC cryptography on node:crypto: key tags, DS digests and signature
 * verification for the algorithms a validator may meet today (RFC 8624).
 */
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { encodeName } from "./wire.js";

export const ALGORITHM_NAMES: Record<number, string> = {
  1: "RSAMD5",
  3: "DSA",
  5: "RSASHA1",
  6: "DSA-NSEC3-SHA1",
  7: "RSASHA1-NSEC3-SHA1",
  8: "RSASHA256",
  10: "RSASHA512",
  12: "ECC-GOST",
  13: "ECDSAP256SHA256",
  14: "ECDSAP384SHA384",
  15: "ED25519",
  16: "ED448",
};

interface AlgorithmSpec {
  hash: string | null;
  key: (publicKey: Buffer) => KeyObject;
  dsaEncoding?: "ieee-p1363";
}

function base64url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

/** RFC 3110: a one-byte exponent length (or zero and two bytes), the exponent, the modulus. */
function rsaKey(publicKey: Buffer): KeyObject {
  let offset = 1;
  let exponentLength = publicKey[0];
  if (exponentLength === 0) {
    exponentLength = publicKey.readUInt16BE(1);
    offset = 3;
  }
  const exponent = publicKey.subarray(offset, offset + exponentLength);
  const modulus = publicKey.subarray(offset + exponentLength);
  if (exponent.length === 0 || modulus.length === 0) throw new Error("malformed RSA public key");
  return createPublicKey({ key: { kty: "RSA", n: base64url(modulus), e: base64url(exponent) }, format: "jwk" });
}

function ecKey(curve: "P-256" | "P-384", size: number) {
  return (publicKey: Buffer): KeyObject => {
    if (publicKey.length !== size * 2) throw new Error(`malformed ${curve} public key`);
    return createPublicKey({
      key: {
        kty: "EC",
        crv: curve,
        x: base64url(publicKey.subarray(0, size)),
        y: base64url(publicKey.subarray(size)),
      },
      format: "jwk",
    });
  };
}

function edKey(curve: "Ed25519" | "Ed448", size: number) {
  return (publicKey: Buffer): KeyObject => {
    if (publicKey.length !== size) throw new Error(`malformed ${curve} public key`);
    return createPublicKey({ key: { kty: "OKP", crv: curve, x: base64url(publicKey) }, format: "jwk" });
  };
}

const ALGORITHMS: Record<number, AlgorithmSpec> = {
  5: { hash: "sha1", key: rsaKey },
  7: { hash: "sha1", key: rsaKey },
  8: { hash: "sha256", key: rsaKey },
  10: { hash: "sha512", key: rsaKey },
  13: { hash: "sha256", key: ecKey("P-256", 32), dsaEncoding: "ieee-p1363" },
  14: { hash: "sha384", key: ecKey("P-384", 48), dsaEncoding: "ieee-p1363" },
  15: { hash: null, key: edKey("Ed25519", 32) },
  16: { hash: null, key: edKey("Ed448", 57) },
};

const DIGESTS: Record<number, string> = {
  1: "sha1",
  2: "sha256",
  4: "sha384",
};

export function isSupportedAlgorithm(algorithm: number): boolean {
  return algorithm in ALGORITHMS;
}

export function isSupportedDigest(digestType: number): boolean {
  return digestType in DIGESTS;
}

export function algorithmName(algorithm: number): string {
  return ALGORITHM_NAMES[algorithm] ?? `algorithm ${algorithm}`;
}

/** RFC 4034 appendix B. Algorithm 1 has its own rule; nothing validates it, but its tag still names it. */
export function keyTag(dnskeyRdata: Buffer): number {
  if (dnskeyRdata[3] === 1) {
    return dnskeyRdata.length >= 4 ? dnskeyRdata.readUInt16BE(dnskeyRdata.length - 3) : 0;
  }
  let acc = 0;
  for (let i = 0; i < dnskeyRdata.length; i++) {
    acc += i & 1 ? dnskeyRdata[i] : dnskeyRdata[i] << 8;
  }
  acc += (acc >> 16) & 0xffff;
  return acc & 0xffff;
}

/** The digest a DS record holds for a DNSKEY: hash(owner name | DNSKEY RDATA). */
export function dsDigest(owner: string, dnskeyRdata: Buffer, digestType: number): Buffer {
  const hash = DIGESTS[digestType];
  if (!hash) throw new Error(`unsupported DS digest type ${digestType}`);
  return createHash(hash).update(encodeName(owner)).update(dnskeyRdata).digest();
}

/** True when `signature` over `data` verifies with the DNSKEY public key; throws for an unsupported algorithm. */
export function verifySignature(algorithm: number, publicKey: Buffer, data: Buffer, signature: Buffer): boolean {
  const spec = ALGORITHMS[algorithm];
  if (!spec) throw new Error(`unsupported algorithm ${algorithmName(algorithm)}`);
  let key: KeyObject;
  try {
    key = spec.key(publicKey);
  } catch {
    return false;
  }
  try {
    return verify(spec.hash, data, spec.dsaEncoding ? { key, dsaEncoding: spec.dsaEncoding } : key, signature);
  } catch {
    return false;
  }
}

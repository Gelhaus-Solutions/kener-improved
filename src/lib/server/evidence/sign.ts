import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import fs from "node:fs";

/**
 * Signing the manifest (J5).
 *
 * The manifest lists every file with its SHA-256, so signing the manifest signs
 * the archive. Ed25519 because it has no parameters to choose wrongly, and the
 * signature is detached JSON beside the manifest so a reader needs nothing but
 * `openssl pkeyutl` or Node to check it.
 *
 * The key is the operator's: Kener never generates, stores or rotates it. An
 * instance that sets no key still produces a hashed archive, which proves the
 * files were not changed after the manifest was written and nothing about who
 * wrote the manifest. The manifest says which of the two it is.
 */

export interface ManifestSignature {
  algorithm: "ed25519";
  /** SHA-256 of the public key's SPKI DER, first 16 hex chars. Names the key; is not a secret. */
  key_id: string;
  /** Base64 over the exact bytes of `manifest.json`. */
  signature: string;
}

export function keyIdOf(publicKey: KeyObject): string {
  const der = publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

export function loadPrivateKey(path: string): KeyObject {
  const key = createPrivateKey(fs.readFileSync(path));
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`The signing key must be Ed25519, not ${key.asymmetricKeyType}.`);
  }
  return key;
}

export function loadPublicKey(path: string): KeyObject {
  const key = createPublicKey(fs.readFileSync(path));
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`The public key must be Ed25519, not ${key.asymmetricKeyType}.`);
  }
  return key;
}

export function signManifest(manifest: Buffer, privateKey: KeyObject): ManifestSignature {
  return {
    algorithm: "ed25519",
    key_id: keyIdOf(createPublicKey(privateKey)),
    signature: sign(null, manifest, privateKey).toString("base64"),
  };
}

export function verifyManifest(manifest: Buffer, signature: ManifestSignature, publicKey: KeyObject): boolean {
  if (signature.algorithm !== "ed25519") return false;
  return verify(null, manifest, publicKey, Buffer.from(signature.signature, "base64"));
}

import { createHash } from "node:crypto";
import { createGunzip } from "node:zlib";
import type { Readable } from "node:stream";
import type { KeyObject } from "node:crypto";
import { TarReader } from "./tar.js";
import { verifyManifest, type ManifestSignature } from "./sign.js";
import type { Manifest } from "./bundle.js";

/**
 * Checking an archive against its own manifest (J5).
 *
 * Streams the archive once, hashing each file as it passes, so verifying a
 * year of audit trail costs no more memory than verifying a day.
 */

export type SignatureState = "valid" | "invalid" | "unchecked" | "absent";

export interface VerifyResult {
  ok: boolean;
  files: number;
  signature: SignatureState;
  signingKeyId: string | null;
  problems: string[];
}

export async function verifyArchive(input: Readable, publicKey: KeyObject | null): Promise<VerifyResult> {
  const hashes = new Map<string, { sha256: string; bytes: number }>();
  const small = new Map<string, Buffer[]>();
  let hash = createHash("sha256");
  let bytes = 0;
  let keep: Buffer[] | null = null;

  const reader = new TarReader({
    start(name) {
      hash = createHash("sha256");
      bytes = 0;
      keep = name === "manifest.json" || name === "manifest.sig" ? [] : null;
    },
    data(chunk) {
      hash.update(chunk);
      bytes += chunk.length;
      keep?.push(Buffer.from(chunk));
    },
    end(name) {
      hashes.set(name, { sha256: hash.digest("hex"), bytes });
      if (keep) small.set(name, keep);
      keep = null;
    },
  });

  const gunzip = createGunzip();
  input.on("error", (error) => gunzip.destroy(error));
  input.pipe(gunzip);
  for await (const chunk of gunzip) reader.push(chunk as Buffer);

  const problems: string[] = [];
  if (!reader.complete) problems.push("The archive is truncated: it has no end marker.");

  const manifestBytes = small.has("manifest.json") ? Buffer.concat(small.get("manifest.json")!) : null;
  if (!manifestBytes) {
    return {
      ok: false,
      files: 0,
      signature: "absent",
      signingKeyId: null,
      problems: [...problems, "manifest.json is missing."],
    };
  }

  let manifest: Manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8")) as Manifest;
  } catch {
    return {
      ok: false,
      files: 0,
      signature: "absent",
      signingKeyId: null,
      problems: [...problems, "manifest.json is not valid JSON."],
    };
  }

  const listed = new Set<string>();
  for (const file of manifest.files) {
    listed.add(file.path);
    const seen = hashes.get(file.path);
    if (!seen) problems.push(`${file.path} is listed in the manifest but missing from the archive.`);
    else if (seen.sha256 !== file.sha256 || seen.bytes !== file.bytes)
      problems.push(`${file.path} does not match its manifest entry.`);
  }
  for (const name of hashes.keys()) {
    if (name === "manifest.json" || name === "manifest.sig") continue;
    if (!listed.has(name)) problems.push(`${name} is in the archive but not in the manifest.`);
  }

  let signature: SignatureState = "absent";
  const sigBytes = small.get("manifest.sig");
  if (manifest.signature === "ed25519" && !sigBytes) {
    problems.push("The manifest says it is signed but manifest.sig is missing.");
  } else if (sigBytes) {
    const parsed = JSON.parse(Buffer.concat(sigBytes).toString("utf8")) as ManifestSignature;
    if (!publicKey) signature = "unchecked";
    else if (verifyManifest(manifestBytes, parsed, publicKey)) signature = "valid";
    else {
      signature = "invalid";
      problems.push("The signature does not match the manifest and the given public key.");
    }
  }

  return {
    ok: problems.length === 0,
    files: manifest.files.length,
    signature,
    signingKeyId: manifest.signing_key_id,
    problems,
  };
}

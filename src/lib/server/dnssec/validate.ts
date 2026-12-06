/**
 * Local DNSSEC validation: the answer is accepted only when a chain of
 * signatures leads from it, zone by zone, to the root trust anchor. The
 * resolver is asked with CD set and is trusted for nothing but transport.
 *
 * Only positive answers are proven. A missing DS or signature fails the check
 * rather than being proven insecure through NSEC/NSEC3: a monitor that requires
 * DNSSEC treats an unsigned zone and a stripped signature the same way (DOWN),
 * and an attacker can only make it fail, never pass.
 */
import { algorithmName, dsDigest, isSupportedAlgorithm, isSupportedDigest, keyTag, verifySignature } from "./crypto.js";
import { ROOT_TRUST_ANCHORS, type TrustAnchor } from "./trust-anchor.js";
import {
  CLASS_IN,
  TYPE,
  canonicalName,
  encodeName,
  isAtOrBelow,
  labelsOf,
  parseDnskey,
  parseDs,
  parseRrsig,
  readName,
  type DnsMessage,
  type ResourceRecord,
  type Rrsig,
} from "./wire.js";

const ZONE_KEY_FLAG = 0x0100;
const MAX_CNAME_HOPS = 8;
const MAX_CHAIN_DEPTH = 32;
const RCODE_NXDOMAIN = 3;

export type DnssecFailure =
  /** The zone (or a parent) has no DS: the delegation is not signed. */
  | "unsigned"
  /** A signature, DS digest or key does not check out. */
  | "bogus"
  /** A signature has expired or is not valid yet. */
  | "expired"
  /** The zone uses only algorithms or digests this validator cannot check. */
  | "unsupported"
  /** The resolver failed or gave no usable answer. */
  | "resolver";

export interface ChainLink {
  zone: string;
  /** How the zone's keys were trusted: the root anchor, or a DS in the parent. */
  trustedBy: "anchor" | "ds";
  /** Key tags of the keys a DS (or the anchor) points at and that signed the DNSKEY set. */
  keyTags: number[];
  algorithms: string[];
  /** Earliest expiry, in UTC seconds, of the signatures this link relies on. */
  signatureExpires: number;
}

export interface ChainValidation {
  secure: boolean;
  failure?: DnssecFailure;
  /** What failed, naming the zone and record; absent when secure. */
  reason?: string;
  /** From the root down to the zone that signed the answer, as far as it validated. */
  links: ChainLink[];
  /** The validated RRset of the asked type (after any CNAMEs); empty unless secure. */
  answers: ResourceRecord[];
  /** Earliest expiry, in UTC seconds, of every signature the result relies on. */
  signatureExpires?: number;
}

export type Querier = (name: string, type: number) => Promise<DnsMessage>;

export interface ValidateOptions {
  /** UTC seconds; defaults to the clock. */
  now?: number;
  trustAnchors?: TrustAnchor[];
}

class ValidationError extends Error {
  constructor(
    readonly failure: DnssecFailure,
    message: string,
  ) {
    super(message);
  }
}

const TYPE_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries({ ...TYPE, AAAA: 28, TXT: 16, CAA: 257 }).map(([k, v]) => [v, k]),
);

function typeName(type: number): string {
  return TYPE_NAMES[type] ?? `TYPE${type}`;
}

/** RFC 1982 serial arithmetic on 32-bit timestamps: the signed distance from `now` to `value`. */
function serialDistance(value: number, now: number): number {
  const diff = (value - (now >>> 0)) >>> 0;
  return diff >= 0x80000000 ? diff - 0x100000000 : diff;
}

/** The absolute UTC second a 32-bit RRSIG timestamp stands for, read near `now`. */
export function absoluteTime(value: number, now: number): number {
  return now + serialDistance(value, now);
}

/** The data an RRSIG signs (RFC 4034 section 3.1.8.1, with the canonical order of section 6.3). */
export function signedData(rrsig: Rrsig, owner: string, type: number, records: ResourceRecord[]): Buffer {
  const ownerLabels = labelsOf(owner);
  let signedOwner = canonicalName(owner);
  if (rrsig.labels < ownerLabels.length) {
    signedOwner = `*.${ownerLabels.slice(ownerLabels.length - rrsig.labels).join(".")}.`;
  }
  const ownerWire = encodeName(signedOwner);
  const unique = new Map<string, Buffer>();
  for (const record of records) unique.set(record.rdata.toString("hex"), record.rdata);
  const sorted = [...unique.values()].sort(Buffer.compare);
  const parts: Buffer[] = [rrsig.head];
  for (const rdata of sorted) {
    const fixed = Buffer.alloc(10);
    fixed.writeUInt16BE(type, 0);
    fixed.writeUInt16BE(CLASS_IN, 2);
    fixed.writeUInt32BE(rrsig.originalTtl, 4);
    fixed.writeUInt16BE(rdata.length, 8);
    parts.push(ownerWire, fixed, rdata);
  }
  return Buffer.concat(parts);
}

interface ZoneKey {
  tag: number;
  algorithm: number;
  publicKey: Buffer;
}

interface Verified {
  expires: number;
  keyTag: number;
  algorithm: number;
}

/**
 * Checks an RRset against the signatures in the same section, using only `keys`
 * and requiring `signer` as the signer name. Succeeds on the first signature
 * that verifies; otherwise names the most telling failure.
 */
export function verifyRrset(
  owner: string,
  type: number,
  records: ResourceRecord[],
  rrsigRecords: ResourceRecord[],
  signer: string,
  keys: ZoneKey[],
  now: number,
): Verified {
  const label = `${canonicalName(owner)} ${typeName(type)}`;
  const sigs = rrsigRecords
    .filter((r) => r.type === TYPE.RRSIG && r.name === canonicalName(owner))
    .map((r) => parseRrsig(r.rdata))
    .filter((sig) => sig.typeCovered === type);
  if (sigs.length === 0) throw new ValidationError("unsigned", `${label} has no signature`);

  let failure: ValidationError | undefined;
  const note = (error: ValidationError) => {
    const rank = { bogus: 3, expired: 2, unsupported: 1, unsigned: 0, resolver: 0 } as const;
    if (!failure || rank[error.failure] > rank[failure.failure]) failure = error;
  };

  for (const sig of sigs) {
    if (sig.signerName !== canonicalName(signer)) {
      note(new ValidationError("bogus", `${label} is signed by ${sig.signerName}, expected ${canonicalName(signer)}`));
      continue;
    }
    if (sig.labels > labelsOf(owner).length) {
      note(new ValidationError("bogus", `${label} has a signature with too many labels`));
      continue;
    }
    if (!isSupportedAlgorithm(sig.algorithm)) {
      note(new ValidationError("unsupported", `${label} is signed with ${algorithmName(sig.algorithm)}`));
      continue;
    }
    if (serialDistance(sig.inception, now) > 0) {
      note(
        new ValidationError(
          "expired",
          `the signature on ${label} (key ${sig.keyTag}) is not valid until ${new Date(absoluteTime(sig.inception, now) * 1000).toISOString()}`,
        ),
      );
      continue;
    }
    if (serialDistance(sig.expiration, now) < 0) {
      note(
        new ValidationError(
          "expired",
          `the signature on ${label} (key ${sig.keyTag}) expired at ${new Date(absoluteTime(sig.expiration, now) * 1000).toISOString()}`,
        ),
      );
      continue;
    }
    const candidates = keys.filter((k) => k.tag === sig.keyTag && k.algorithm === sig.algorithm);
    if (candidates.length === 0) {
      note(new ValidationError("bogus", `${label} is signed by key ${sig.keyTag}, which ${signer} does not publish`));
      continue;
    }
    const data = signedData(sig, owner, type, records);
    if (candidates.some((k) => verifySignature(sig.algorithm, k.publicKey, data, sig.signature))) {
      return { expires: absoluteTime(sig.expiration, now), keyTag: sig.keyTag, algorithm: sig.algorithm };
    }
    note(new ValidationError("bogus", `the signature on ${label} by key ${sig.keyTag} does not verify`));
  }
  throw failure!;
}

function rrset(records: ResourceRecord[], owner: string, type: number): ResourceRecord[] {
  const name = canonicalName(owner);
  return records.filter((r) => r.name === name && r.type === type);
}

function signerOf(sigRecords: ResourceRecord[], owner: string, type: number): string | undefined {
  const name = canonicalName(owner);
  for (const r of sigRecords) {
    if (r.type !== TYPE.RRSIG || r.name !== name) continue;
    const sig = parseRrsig(r.rdata);
    if (sig.typeCovered === type) return sig.signerName;
  }
  return undefined;
}

async function ask(query: Querier, name: string, type: number): Promise<DnsMessage> {
  let message: DnsMessage;
  try {
    message = await query(name, type);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    throw new ValidationError("resolver", `query for ${canonicalName(name)} ${typeName(type)} failed: ${text}`);
  }
  if (message.rcode !== 0 && message.rcode !== RCODE_NXDOMAIN) {
    throw new ValidationError(
      "resolver",
      `the resolver answered ${canonicalName(name)} ${typeName(type)} with RCODE ${message.rcode}`,
    );
  }
  return message;
}

class ChainWalker {
  private readonly zones = new Map<string, Promise<ZoneKey[]>>();
  readonly links = new Map<string, ChainLink>();
  private depth = 0;

  constructor(
    private readonly query: Querier,
    private readonly now: number,
    private readonly anchors: TrustAnchor[],
  ) {}

  /** The validated keys of a zone; validates its DS in the parent (recursively) first. */
  async zoneKeys(zone: string): Promise<ZoneKey[]> {
    const name = canonicalName(zone);
    let pending = this.zones.get(name);
    if (!pending) {
      if (++this.depth > MAX_CHAIN_DEPTH) throw new ValidationError("bogus", "the chain is deeper than any real one");
      pending = this.loadZoneKeys(name);
      this.zones.set(name, pending);
    }
    return pending;
  }

  private async trustedDs(zone: string): Promise<{
    ds: { keyTag: number; algorithm: number; digestType: number; digest: Buffer }[];
    expires?: number;
  }> {
    if (zone === ".") {
      return { ds: this.anchors };
    }
    const message = await ask(this.query, zone, TYPE.DS);
    const dsRecords = rrset(message.answers, zone, TYPE.DS);
    if (dsRecords.length === 0) {
      await this.walkParentChain(message, zone);
      throw new ValidationError("unsigned", `${zone} has no DS record in its parent: the zone is not signed`);
    }
    const parent = signerOf(message.answers, zone, TYPE.DS);
    if (!parent) throw new ValidationError("unsigned", `the DS set of ${zone} has no signature`);
    if (parent === zone || !isAtOrBelow(zone, parent)) {
      throw new ValidationError("bogus", `the DS set of ${zone} is signed by ${parent}, which is not a parent zone`);
    }
    const parentKeys = await this.zoneKeys(parent);
    const verified = verifyRrset(zone, TYPE.DS, dsRecords, message.answers, parent, parentKeys, this.now);
    this.extendLink(parent, verified.expires);
    return { ds: dsRecords.map((r) => parseDs(r.rdata)), expires: verified.expires };
  }

  /**
   * A DS-less answer names the parent in its authority SOA. Its chain is walked
   * so the result still shows how far the trust reached; a failure there
   * changes nothing, the zone is unsigned either way.
   */
  private async walkParentChain(message: DnsMessage, zone: string) {
    const soa = message.authority.find((r) => r.type === TYPE.SOA);
    if (!soa || soa.name === zone || !isAtOrBelow(zone, soa.name)) return;
    try {
      await this.zoneKeys(soa.name);
    } catch {
      // Only for the record.
    }
  }

  private extendLink(zone: string, expires: number) {
    const link = this.links.get(zone);
    if (link) link.signatureExpires = Math.min(link.signatureExpires, expires);
  }

  private async loadZoneKeys(zone: string): Promise<ZoneKey[]> {
    const { ds, expires: dsExpires } = await this.trustedDs(zone);
    const message = await ask(this.query, zone, TYPE.DNSKEY);
    const dnskeyRecords = rrset(message.answers, zone, TYPE.DNSKEY);
    if (dnskeyRecords.length === 0) {
      throw new ValidationError("bogus", `${zone} has a DS record but publishes no DNSKEY`);
    }
    const keys = dnskeyRecords
      .map((r) => ({ rdata: r.rdata, key: parseDnskey(r.rdata) }))
      .filter(({ key }) => key.protocol === 3 && (key.flags & ZONE_KEY_FLAG) !== 0)
      .map(({ rdata, key }) => ({ rdata, tag: keyTag(rdata), algorithm: key.algorithm, publicKey: key.publicKey }));

    const usableDs = ds.filter((d) => isSupportedAlgorithm(d.algorithm) && isSupportedDigest(d.digestType));
    if (usableDs.length === 0) {
      const algs = [...new Set(ds.map((d) => algorithmName(d.algorithm)))].join(", ");
      throw new ValidationError(
        "unsupported",
        `${zone} is only vouched for with ${algs} or digests this validator cannot check`,
      );
    }
    const entryPoints = keys.filter((k) =>
      usableDs.some(
        (d) =>
          d.keyTag === k.tag && d.algorithm === k.algorithm && dsDigest(zone, k.rdata, d.digestType).equals(d.digest),
      ),
    );
    if (entryPoints.length === 0) {
      const tags = usableDs.map((d) => d.keyTag).join(", ");
      const source = zone === "." ? "the root trust anchor" : `the DS in the parent`;
      throw new ValidationError("bogus", `no DNSKEY of ${zone} matches ${source} (key ${tags})`);
    }
    const verified = verifyRrset(zone, TYPE.DNSKEY, dnskeyRecords, message.answers, zone, entryPoints, this.now);
    this.links.set(zone, {
      zone,
      trustedBy: zone === "." ? "anchor" : "ds",
      keyTags: entryPoints.map((k) => k.tag),
      algorithms: [...new Set(entryPoints.map((k) => algorithmName(k.algorithm)))],
      signatureExpires: Math.min(verified.expires, dsExpires ?? verified.expires),
    });
    return keys;
  }
}

function orderedLinks(links: Map<string, ChainLink>, leaf: string | undefined): ChainLink[] {
  return [...links.values()]
    .filter((link) => leaf === undefined || isAtOrBelow(leaf, link.zone))
    .sort((a, b) => labelsOf(a.zone).length - labelsOf(b.zone).length);
}

/**
 * Validates `name`/`type` from the root trust anchor down. CNAMEs are followed
 * and each is validated in its own zone.
 */
export async function validateChain(
  name: string,
  type: number,
  query: Querier,
  options: ValidateOptions = {},
): Promise<ChainValidation> {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const walker = new ChainWalker(query, now, options.trustAnchors ?? ROOT_TRUST_ANCHORS);
  let leafZone: string | undefined;
  const expiries: number[] = [];
  try {
    const message = await ask(query, name, type);
    let current = canonicalName(name);
    for (let hop = 0; ; hop++) {
      if (hop > MAX_CNAME_HOPS) throw new ValidationError("bogus", `more than ${MAX_CNAME_HOPS} CNAMEs from ${name}`);
      const records = rrset(message.answers, current, type);
      const cname = records.length === 0 && type !== TYPE.CNAME ? rrset(message.answers, current, TYPE.CNAME) : [];
      const target = records.length > 0 ? records : cname;
      const targetType = records.length > 0 ? type : TYPE.CNAME;
      if (target.length === 0) {
        const why = message.rcode === RCODE_NXDOMAIN ? "does not exist" : `has no ${typeName(type)} record`;
        throw new ValidationError("resolver", `${current} ${why}`);
      }
      const signer = signerOf(message.answers, current, targetType);
      if (!signer) throw new ValidationError("unsigned", `${current} ${typeName(targetType)} has no signature`);
      if (!isAtOrBelow(current, signer)) {
        throw new ValidationError("bogus", `${current} is signed by ${signer}, which is not one of its zones`);
      }
      leafZone = signer;
      const keys = await walker.zoneKeys(signer);
      const verified = verifyRrset(current, targetType, target, message.answers, signer, keys, now);
      expiries.push(verified.expires);
      if (targetType === type) {
        // Every zone walked counts, including those of CNAMEs on the way.
        expiries.push(...[...walker.links.values()].map((l) => l.signatureExpires));
        return {
          secure: true,
          links: orderedLinks(walker.links, leafZone),
          answers: target,
          signatureExpires: Math.min(...expiries),
        };
      }
      current = readName(target[0].rdata, 0).name;
    }
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    return {
      secure: false,
      failure: error.failure,
      reason: error.message,
      links: orderedLinks(walker.links, leafZone),
      answers: [],
    };
  }
}

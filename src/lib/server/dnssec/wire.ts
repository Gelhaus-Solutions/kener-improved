/**
 * The DNS wire format, as far as DNSSEC validation needs it: queries with the
 * DO and CD bits, and responses whose RDATA is kept in canonical form
 * (RFC 4034 section 6.2: names expanded and lowercased) so signatures can be
 * checked over it.
 */

export const TYPE = {
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  MB: 7,
  MG: 8,
  MR: 9,
  PTR: 12,
  MINFO: 14,
  MX: 15,
  RP: 17,
  AFSDB: 18,
  RT: 21,
  PX: 26,
  SRV: 33,
  NAPTR: 35,
  KX: 36,
  DNAME: 39,
  OPT: 41,
  DS: 43,
  RRSIG: 46,
  DNSKEY: 48,
} as const;

export const CLASS_IN = 1;
export const EDNS_UDP_PAYLOAD_SIZE = 1232;
const MAX_NAME_LENGTH = 255;
const MAX_POINTER_HOPS = 64;

export interface ResourceRecord {
  /** Owner name, lowercase, fully qualified with the trailing dot ("." for the root). */
  name: string;
  type: number;
  class: number;
  ttl: number;
  /** RDATA in canonical form: embedded names expanded and lowercased. */
  rdata: Buffer;
}

export interface DnsMessage {
  id: number;
  tc: boolean;
  ad: boolean;
  cd: boolean;
  rcode: number;
  question: { name: string; type: number; class: number } | undefined;
  answers: ResourceRecord[];
  authority: ResourceRecord[];
}

/** Lowercase and fully qualify a name: "Example.COM" becomes "example.com.". */
export function canonicalName(name: string): string {
  const trimmed = name.trim().toLowerCase();
  if (trimmed === "" || trimmed === ".") return ".";
  return trimmed.endsWith(".") ? trimmed : `${trimmed}.`;
}

export function labelsOf(name: string): string[] {
  const canonical = canonicalName(name);
  return canonical === "." ? [] : canonical.slice(0, -1).split(".");
}

/** The parent of a name: "a.example.com." gives "example.com.", the root has none. */
export function parentOf(name: string): string | undefined {
  const labels = labelsOf(name);
  if (labels.length === 0) return undefined;
  return labels.length === 1 ? "." : `${labels.slice(1).join(".")}.`;
}

/** True when `child` equals `ancestor` or lies below it. */
export function isAtOrBelow(child: string, ancestor: string): boolean {
  const c = canonicalName(child);
  const a = canonicalName(ancestor);
  return a === "." || c === a || c.endsWith(`.${a}`);
}

/** A name in uncompressed wire form, lowercased. */
export function encodeName(name: string): Buffer {
  const parts: Buffer[] = [];
  for (const label of labelsOf(name)) {
    const bytes = Buffer.from(label, "ascii");
    if (bytes.length === 0 || bytes.length > 63) {
      throw new Error(`invalid label in ${name}`);
    }
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  parts.push(Buffer.from([0]));
  const out = Buffer.concat(parts);
  if (out.length > MAX_NAME_LENGTH) throw new Error(`name too long: ${name}`);
  return out;
}

/** Builds a query with RD, an EDNS0 OPT record carrying DO, and optionally CD. */
export function buildQuery(
  name: string,
  type: number,
  id: number,
  options: { checkingDisabled?: boolean } = {},
): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id & 0xffff, 0);
  header[2] = 0x01; // RD
  header[3] = options.checkingDisabled ? 0x10 : 0x00;
  header.writeUInt16BE(1, 4); // QDCOUNT
  header.writeUInt16BE(1, 10); // ARCOUNT: the OPT record
  const question = Buffer.alloc(4);
  question.writeUInt16BE(type, 0);
  question.writeUInt16BE(CLASS_IN, 2);
  const opt = Buffer.from([
    0x00, // root owner
    TYPE.OPT >> 8,
    TYPE.OPT & 0xff,
    EDNS_UDP_PAYLOAD_SIZE >> 8,
    EDNS_UDP_PAYLOAD_SIZE & 0xff,
    0x00, // extended rcode
    0x00, // version
    0x80, // DO
    0x00,
    0x00,
    0x00, // rdlength
  ]);
  return Buffer.concat([header, encodeName(name), question, opt]);
}

/** Reads a possibly compressed name; returns it with the offset after it in the message. */
export function readName(message: Buffer, start: number): { name: string; next: number } {
  const labels: string[] = [];
  let offset = start;
  let next = -1;
  let hops = 0;
  let length = 1;
  for (;;) {
    if (offset >= message.length) throw new Error("name runs past the end of the message");
    const len = message[offset];
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= message.length) throw new Error("truncated compression pointer");
      if (++hops > MAX_POINTER_HOPS) throw new Error("compression pointer loop");
      if (next < 0) next = offset + 2;
      offset = ((len & 0x3f) << 8) | message[offset + 1];
      continue;
    }
    if ((len & 0xc0) !== 0) throw new Error("unsupported label type");
    if (len === 0) {
      if (next < 0) next = offset + 1;
      break;
    }
    if (offset + 1 + len > message.length) throw new Error("label runs past the end of the message");
    length += len + 1;
    if (length > MAX_NAME_LENGTH) throw new Error("name too long");
    labels.push(
      message
        .subarray(offset + 1, offset + 1 + len)
        .toString("latin1")
        .toLowerCase(),
    );
    offset += 1 + len;
  }
  return { name: labels.length === 0 ? "." : `${labels.join(".")}.`, next };
}

type RdataPart = "name" | number | "string";

/**
 * The layout of RDATA for types that carry domain names (RFC 4034 section 6.2,
 * as amended by RFC 6840 section 5.1). A number is that many opaque bytes,
 * "string" a length-prefixed character string; whatever follows the layout is
 * copied as is.
 */
const NAME_LAYOUTS: Record<number, RdataPart[]> = {
  [TYPE.NS]: ["name"],
  [TYPE.CNAME]: ["name"],
  [TYPE.SOA]: ["name", "name"],
  [TYPE.MB]: ["name"],
  [TYPE.MG]: ["name"],
  [TYPE.MR]: ["name"],
  [TYPE.PTR]: ["name"],
  [TYPE.MINFO]: ["name", "name"],
  [TYPE.MX]: [2, "name"],
  [TYPE.RP]: ["name", "name"],
  [TYPE.AFSDB]: [2, "name"],
  [TYPE.RT]: [2, "name"],
  [TYPE.PX]: [2, "name", "name"],
  [TYPE.SRV]: [6, "name"],
  [TYPE.NAPTR]: [4, "string", "string", "string", "name"],
  [TYPE.KX]: [2, "name"],
  [TYPE.DNAME]: ["name"],
  [TYPE.RRSIG]: [18, "name"],
};

function canonicalRdata(message: Buffer, type: number, start: number, end: number): Buffer {
  const layout = NAME_LAYOUTS[type];
  if (!layout) return Buffer.from(message.subarray(start, end));
  const parts: Buffer[] = [];
  let offset = start;
  for (const part of layout) {
    if (part === "name") {
      const { name, next } = readName(message, offset);
      parts.push(encodeName(name));
      offset = next;
    } else {
      const size = part === "string" ? message[offset] + 1 : part;
      parts.push(Buffer.from(message.subarray(offset, offset + size)));
      offset += size;
    }
    if (offset > end) throw new Error(`RDATA of type ${type} overruns its length`);
  }
  parts.push(Buffer.from(message.subarray(offset, end)));
  return Buffer.concat(parts);
}

function readRecords(message: Buffer, offset: number, count: number): { records: ResourceRecord[]; next: number } {
  const records: ResourceRecord[] = [];
  for (let i = 0; i < count; i++) {
    const { name, next } = readName(message, offset);
    if (next + 10 > message.length) throw new Error("record header runs past the end of the message");
    const type = message.readUInt16BE(next);
    const klass = message.readUInt16BE(next + 2);
    const ttl = message.readUInt32BE(next + 4);
    const rdlength = message.readUInt16BE(next + 8);
    const rdStart = next + 10;
    const rdEnd = rdStart + rdlength;
    if (rdEnd > message.length) throw new Error("RDATA runs past the end of the message");
    if (type !== TYPE.OPT) {
      records.push({ name, type, class: klass, ttl, rdata: canonicalRdata(message, type, rdStart, rdEnd) });
    }
    offset = rdEnd;
  }
  return { records, next: offset };
}

export function parseMessage(message: Buffer): DnsMessage {
  if (message.length < 12) throw new Error("DNS response is shorter than a header");
  const qdcount = message.readUInt16BE(4);
  const ancount = message.readUInt16BE(6);
  const nscount = message.readUInt16BE(8);
  let offset = 12;
  let question: DnsMessage["question"];
  for (let i = 0; i < qdcount; i++) {
    const { name, next } = readName(message, offset);
    if (next + 4 > message.length) throw new Error("question runs past the end of the message");
    if (i === 0) question = { name, type: message.readUInt16BE(next), class: message.readUInt16BE(next + 2) };
    offset = next + 4;
  }
  const answers = readRecords(message, offset, ancount);
  const authority = readRecords(message, answers.next, nscount);
  return {
    id: message.readUInt16BE(0),
    tc: (message[2] & 0x02) !== 0,
    ad: (message[3] & 0x20) !== 0,
    cd: (message[3] & 0x10) !== 0,
    rcode: message[3] & 0x0f,
    question,
    answers: answers.records,
    authority: authority.records,
  };
}

export interface Rrsig {
  typeCovered: number;
  algorithm: number;
  labels: number;
  originalTtl: number;
  /** Seconds since the epoch, as a 32-bit serial (RFC 4034 section 3.1.5). */
  expiration: number;
  inception: number;
  keyTag: number;
  signerName: string;
  signature: Buffer;
  /** The RDATA up to the signature, with the signer name canonical: the head of the signed data. */
  head: Buffer;
}

export function parseRrsig(rdata: Buffer): Rrsig {
  if (rdata.length < 19) throw new Error("RRSIG RDATA too short");
  const { name: signerName, next } = readName(rdata, 18);
  return {
    typeCovered: rdata.readUInt16BE(0),
    algorithm: rdata[2],
    labels: rdata[3],
    originalTtl: rdata.readUInt32BE(4),
    expiration: rdata.readUInt32BE(8),
    inception: rdata.readUInt32BE(12),
    keyTag: rdata.readUInt16BE(16),
    signerName,
    signature: Buffer.from(rdata.subarray(next)),
    head: Buffer.from(rdata.subarray(0, next)),
  };
}

export interface Dnskey {
  flags: number;
  protocol: number;
  algorithm: number;
  publicKey: Buffer;
}

export function parseDnskey(rdata: Buffer): Dnskey {
  if (rdata.length < 4) throw new Error("DNSKEY RDATA too short");
  return {
    flags: rdata.readUInt16BE(0),
    protocol: rdata[2],
    algorithm: rdata[3],
    publicKey: Buffer.from(rdata.subarray(4)),
  };
}

export interface Ds {
  keyTag: number;
  algorithm: number;
  digestType: number;
  digest: Buffer;
}

export function parseDs(rdata: Buffer): Ds {
  if (rdata.length < 5) throw new Error("DS RDATA too short");
  return {
    keyTag: rdata.readUInt16BE(0),
    algorithm: rdata[2],
    digestType: rdata[3],
    digest: Buffer.from(rdata.subarray(4)),
  };
}

/**
 * The data of a record as the DNS monitor compares it, in the same form the
 * unvalidated path (dns2) produces, so expected values match either way.
 */
export function rdataToText(record: ResourceRecord): string {
  const { rdata } = record;
  switch (record.type) {
    case TYPE.A:
      return Array.from(rdata).join(".");
    case 28: {
      const groups: number[] = [];
      for (let i = 0; i + 1 < rdata.length; i += 2) groups.push(rdata.readUInt16BE(i));
      // dns2's toIPv6, kept as is: existing expected values were written against it.
      return groups
        .map((part) => (part > 0 ? part.toString(16) : "0"))
        .join(":")
        .replace(/\b(?:0+:){1,}/, ":");
    }
    case TYPE.NS:
    case TYPE.CNAME:
    case TYPE.PTR:
    case TYPE.DNAME:
      return readName(rdata, 0).name;
    case TYPE.MX:
      return readName(rdata, 2).name;
    case 16: {
      const parts: Buffer[] = [];
      let offset = 0;
      while (offset < rdata.length) {
        const len = rdata[offset];
        parts.push(rdata.subarray(offset + 1, offset + 1 + len));
        offset += 1 + len;
      }
      return Buffer.concat(parts).toString("utf8");
    }
    default:
      return rdata.toString("hex");
  }
}

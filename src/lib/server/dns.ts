import dns2 from "dns2";
import dgram, { type Socket } from "dgram";
import tls from "tls";
import { Resolver as NodeResolver } from "node:dns/promises";
import { AllRecordTypes, IsValidHost } from "../clientTools";

interface DNSAnswer {
  name: string;
  ttl: number;
  address?: string;
  ns?: string;
  domain?: string;
  exchange?: string;
  priority?: number;
  data?: unknown;
}

interface DNSResponse {
  answers: DNSAnswer[];
  /** Header facts read from the raw message; set for every parsed response. */
  flags?: DnsResponseFlags;
}

export interface DnsResponseFlags {
  /** Authenticated Data: the resolver validated the answer. */
  ad: boolean;
  /** Truncated: the answer did not fit the transport. */
  tc: boolean;
  rcode: number;
}

export interface DnsQueryBuildOptions {
  /** Set the DO bit (EDNS0) so the resolver validates and returns signatures. */
  dnssec?: boolean;
  /** Set the CD bit: the resolver answers even when validation fails. */
  checkingDisabled?: boolean;
}

/**
 * `validated`: the resolver set AD. `bogus`: validation failed (SERVFAIL that
 * disappears with CD set). `unvalidated`: signatures are present but the
 * resolver did not set AD. `unsigned`: no signatures at all.
 */
export type DnssecStatus = "validated" | "bogus" | "unvalidated" | "unsigned" | "servfail" | "truncated";

export interface DnssecAssessment {
  status: DnssecStatus;
  rcode: number;
}

export interface DnssecRecordResult {
  records: Record<string, DNSRecordResult[]>;
  dnssec: DnssecAssessment;
}

interface DNSRecordResult {
  name: string;
  type: string;
  ttl: number;
  data: unknown;
}

export interface DnsQueryOptions {
  /** Require a DNSSEC-validated answer; queries a validating resolver directly. */
  validateDnssec?: boolean;
  transport?: "UDP" | "TLS";
  nameserverOverride?: string;
  tlsPort?: number;
  tlsServername?: string;
  allowSelfSignedCert?: boolean;
  timeoutMs?: number;
}

const DEFAULT_DOT_PORT = 853;
const DEFAULT_QUERY_TIMEOUT_MS = 3000;
const DNS_TYPE_RRSIG = 46;
const EDNS_UDP_PAYLOAD_SIZE = 1232;
const RCODE_SERVFAIL = 2;

/** Reads AD, TC and RCODE from a raw DNS message (dns2 does not expose AD). */
export function readResponseFlags(message: Buffer): DnsResponseFlags {
  if (message.length < 4) {
    throw new Error("DNS response is shorter than a header");
  }
  return {
    ad: (message[3] & 0x20) !== 0,
    tc: (message[2] & 0x02) !== 0,
    rcode: message[3] & 0x0f,
  };
}

/** Adds an EDNS0 OPT record with the DO bit, and optionally sets CD, to a built query. */
export function applyDnssecFlags(query: Buffer, options: DnsQueryBuildOptions): Buffer {
  if (!options.dnssec && !options.checkingDisabled) {
    return query;
  }
  const out = Buffer.from(query);
  if (options.checkingDisabled) {
    out[3] |= 0x10;
  }
  if (!options.dnssec) {
    return out;
  }
  const opt = Buffer.from([
    0x00, // root name
    0x00,
    0x29, // type OPT
    EDNS_UDP_PAYLOAD_SIZE >> 8,
    EDNS_UDP_PAYLOAD_SIZE & 0xff,
    0x00, // extended rcode
    0x00, // EDNS version
    0x80, // DO bit
    0x00,
    0x00,
    0x00, // rdlength
  ]);
  out.writeUInt16BE(out.readUInt16BE(10) + 1, 10);
  return Buffer.concat([out, opt]);
}

/** Decides what a response says about the DNSSEC state of the answer. */
export function assessDnssec(
  response: DNSResponse & { flags: DnsResponseFlags },
  checkingDisabledResponse?: DNSResponse & { flags: DnsResponseFlags },
): DnssecAssessment {
  const { flags } = response;
  if (flags.tc) {
    return { status: "truncated", rcode: flags.rcode };
  }
  if (flags.rcode === RCODE_SERVFAIL) {
    const bogus = checkingDisabledResponse !== undefined && checkingDisabledResponse.flags.rcode === 0;
    return { status: bogus ? "bogus" : "servfail", rcode: flags.rcode };
  }
  if (flags.ad) {
    return { status: "validated", rcode: flags.rcode };
  }
  const signed = (response.answers ?? []).some(
    (answer) => Number((answer as { type?: unknown }).type) === DNS_TYPE_RRSIG,
  );
  return { status: signed ? "unvalidated" : "unsigned", rcode: flags.rcode };
}

export function describeDnssecFailure(status: DnssecStatus): string {
  switch (status) {
    case "bogus":
      return "DNSSEC validation failed: the resolver returned SERVFAIL, but the answer is available with checking disabled (broken signature, expired signature or DS mismatch)";
    case "servfail":
      return "the resolver returned SERVFAIL, and not because of DNSSEC validation";
    case "truncated":
      return "the response was truncated, so DNSSEC state could not be determined";
    case "unvalidated":
      return "the answer carries signatures but the resolver did not validate it (AD bit not set); use a validating resolver";
    case "unsigned":
      return "the answer is not DNSSEC-signed (no signatures returned, AD bit not set)";
    case "validated":
      return "";
  }
}

function parseResponse(message: Buffer): DNSResponse & { flags: DnsResponseFlags } {
  // @ts-expect-error dns2 types are incomplete
  const response = dns2.Packet.parse(message) as DNSResponse;
  return { ...response, answers: response.answers ?? [], flags: readResponseFlags(message) };
}

class DNSResolver {
  nameserver: string;
  socket: Socket | null;

  constructor() {
    this.nameserver = "8.8.8.8";
    this.socket = null;
  }

  private getUdpSocket(): Socket {
    if (!this.socket) {
      this.socket = dgram.createSocket("udp4");
    }
    return this.socket;
  }

  createQuery(domain: string, type: string): InstanceType<typeof dns2.Packet> {
    const packet = new dns2.Packet();
    // @ts-expect-error dns2 types are incomplete
    packet.header.id = 1;
    // @ts-expect-error dns2 types are incomplete
    packet.header.rd = 1;
    // @ts-expect-error dns2 types are incomplete
    packet.questions.push({
      name: domain,
      type: AllRecordTypes[type as keyof typeof AllRecordTypes],
      class: 1,
    });
    return packet;
  }

  private resolveTlsServername(nameserver: string, tlsServername?: string): string | undefined {
    const configuredServername = tlsServername?.trim();
    if (configuredServername) {
      return configuredServername;
    }
    if (IsValidHost(nameserver)) {
      return nameserver;
    }
    return undefined;
  }

  async query(
    domain: string,
    recordType: string,
    nameserverOverride?: string,
    build: DnsQueryBuildOptions = {},
  ): Promise<DNSResponse> {
    const socket = this.getUdpSocket();
    return new Promise((resolve, reject) => {
      const query = this.createQuery(domain, recordType);
      const buffer = applyDnssecFlags(query.toBuffer(), build);
      const targetNameserver = nameserverOverride || this.nameserver;
      const timeoutMs = DEFAULT_QUERY_TIMEOUT_MS;

      const onMessage = (message: Buffer) => {
        clearTimeout(timeoutId);
        socket.removeListener("message", onMessage);
        try {
          resolve(parseResponse(message));
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      };

      const timeoutId = setTimeout(() => {
        socket.removeListener("message", onMessage);
        socket.close();
        if (this.socket === socket) {
          this.socket = null;
        }
        reject(new Error(`DNS query timed out for ${domain} (${recordType}) via ${targetNameserver}`));
      }, timeoutMs);

      socket.once("message", onMessage);

      socket.send(buffer, 0, buffer.length, 53, targetNameserver, (err: Error | null) => {
        if (err) {
          clearTimeout(timeoutId);
          socket.removeListener("message", onMessage);
          reject(err);
        }
      });
    });
  }

  async queryOverTls(
    domain: string,
    recordType: string,
    nameserver: string,
    options: Pick<DnsQueryOptions, "tlsPort" | "tlsServername" | "allowSelfSignedCert" | "timeoutMs"> = {},
    build: DnsQueryBuildOptions = {},
  ): Promise<DNSResponse> {
    const query = this.createQuery(domain, recordType);
    const buffer = applyDnssecFlags(query.toBuffer(), build);
    const lengthPrefix = Buffer.alloc(2);
    lengthPrefix.writeUInt16BE(buffer.length, 0);
    const message = Buffer.concat([lengthPrefix, buffer]);
    const port = options.tlsPort ?? DEFAULT_DOT_PORT;
    const timeoutMs = options.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
    const servername = this.resolveTlsServername(nameserver, options.tlsServername);

    return new Promise((resolve, reject) => {
      let responseBuffer = Buffer.alloc(0);
      let expectedLength: number | null = null;

      const socket = tls.connect({
        host: nameserver,
        port,
        servername,
        rejectUnauthorized: !options.allowSelfSignedCert,
      });

      const timeoutId = setTimeout(() => {
        socket.destroy();
        reject(new Error(`DNS-over-TLS query timed out for ${domain} (${recordType}) via ${nameserver}:${port}`));
      }, timeoutMs);

      const cleanup = () => {
        clearTimeout(timeoutId);
      };

      socket.on("error", (err) => {
        cleanup();
        socket.destroy();
        reject(err);
      });

      socket.on("data", (chunk: Buffer) => {
        responseBuffer = Buffer.concat([responseBuffer, chunk]);

        if (expectedLength === null && responseBuffer.length >= 2) {
          expectedLength = responseBuffer.readUInt16BE(0);
        }

        if (expectedLength !== null && responseBuffer.length >= expectedLength + 2) {
          cleanup();
          const responseData = responseBuffer.subarray(2, 2 + expectedLength);
          try {
            const response = parseResponse(responseData);
            socket.destroy();
            resolve(response);
          } catch (error) {
            socket.destroy();
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        }
      });

      socket.on("secureConnect", () => {
        socket.write(message);
      });
    });
  }

  async getAuthoritativeNameServers(domain: string, resolverNameserver?: string): Promise<string[]> {
    const resolver = new NodeResolver();
    resolver.setServers([resolverNameserver || this.nameserver]);

    const labels = domain.replace(/\.$/, "").split(".");
    for (let i = 0; i <= labels.length - 2; i++) {
      const zone = labels.slice(i).join(".");
      try {
        const nameServers = await resolver.resolveNs(zone);
        if (nameServers.length > 0) {
          return nameServers;
        }
      } catch {
        // Try parent zone
      }
    }

    return [];
  }

  async queryAuthoritativeRecord(
    domain: string,
    recordType: string,
    fallbackNameserver?: string,
  ): Promise<DNSResponse> {
    const authoritativeNameServers = await this.getAuthoritativeNameServers(domain, fallbackNameserver);

    for (const ns of authoritativeNameServers) {
      try {
        const response = await this.query(domain, recordType, ns);
        if (response.answers && response.answers.length > 0) {
          return response;
        }
      } catch {
        // Try next authoritative nameserver
      }
    }

    // Fallback to configured recursive resolver
    return await this.query(domain, recordType, fallbackNameserver);
  }

  extractData(answer: DNSAnswer, recordType: string): unknown {
    switch (recordType) {
      case "A":
      case "AAAA":
        return answer.address;
      case "NS":
        return answer.ns;
      case "CNAME":
        return answer.domain;
      case "MX":
        return answer.exchange;
      default:
        return answer.data;
    }
  }

  private async sendQuery(
    domain: string,
    recordType: string,
    options: DnsQueryOptions,
    build: DnsQueryBuildOptions = {},
  ): Promise<DNSResponse> {
    const transport = options.transport ?? "UDP";
    const nameserverOverride = options.nameserverOverride?.trim() || undefined;

    if (transport === "TLS") {
      if (!nameserverOverride) {
        throw new Error("Name server is required for DNS-over-TLS queries");
      }
      return this.queryOverTls(
        domain,
        recordType,
        nameserverOverride,
        {
          tlsPort: options.tlsPort,
          tlsServername: options.tlsServername,
          allowSelfSignedCert: options.allowSelfSignedCert,
          timeoutMs: options.timeoutMs,
        },
        build,
      );
    }
    if (options.validateDnssec) {
      // Authoritative servers never set AD; only a validating resolver can vouch for the chain.
      return this.query(domain, recordType, nameserverOverride, build);
    }
    return this.queryAuthoritativeRecord(domain, recordType, nameserverOverride);
  }

  private toRecords(response: DNSResponse, recordType: string): Record<string, DNSRecordResult[]> {
    return {
      [recordType]: response.answers.map((answer: DNSAnswer) => ({
        name: answer.name,
        type: recordType,
        ttl: answer.ttl,
        data: this.extractData(answer, recordType),
      })),
    };
  }

  private closeSocket(): void {
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
  }

  async getRecord(
    domain: string,
    recordType: string,
    options: DnsQueryOptions = {},
  ): Promise<Record<string, DNSRecordResult[]>> {
    try {
      const response = await this.sendQuery(domain, recordType, options);
      return this.toRecords(response, recordType);
    } catch (error) {
      console.error("Error querying DNS records:", error);
      throw error;
    } finally {
      this.closeSocket();
    }
  }

  /**
   * Queries a validating resolver with the DO bit and reports whether the
   * resolver validated the answer. On SERVFAIL the query is repeated with CD
   * set, to tell a DNSSEC failure from any other resolver failure.
   */
  async getRecordWithDnssec(
    domain: string,
    recordType: string,
    options: DnsQueryOptions = {},
  ): Promise<DnssecRecordResult> {
    const dnssecOptions: DnsQueryOptions = { ...options, validateDnssec: true };
    try {
      const response = (await this.sendQuery(domain, recordType, dnssecOptions, { dnssec: true })) as DNSResponse & {
        flags: DnsResponseFlags;
      };
      let checkingDisabled: (DNSResponse & { flags: DnsResponseFlags }) | undefined;
      if (response.flags.rcode === RCODE_SERVFAIL && !response.flags.tc) {
        checkingDisabled = (await this.sendQuery(domain, recordType, dnssecOptions, {
          dnssec: true,
          checkingDisabled: true,
        })) as DNSResponse & { flags: DnsResponseFlags };
      }
      return {
        records: this.toRecords(response, recordType),
        dnssec: assessDnssec(response, checkingDisabled),
      };
    } catch (error) {
      console.error("Error querying DNS records:", error);
      throw error;
    } finally {
      this.closeSocket();
    }
  }
}

export default DNSResolver;

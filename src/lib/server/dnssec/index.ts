/**
 * Local DNSSEC validation for monitors: asks one recursive resolver (any, it
 * need not validate) and accepts the answer only when its chain leads to the
 * root trust anchor.
 */
import { AllRecordTypes } from "../../clientTools.js";
import { createQuerier, type TransportOptions } from "./transport.js";
import { validateChain, type ChainValidation, type Querier } from "./validate.js";
import { rdataToText } from "./wire.js";

export type { ChainLink, ChainValidation, DnssecFailure } from "./validate.js";

export const DEFAULT_RESOLVER = "8.8.8.8";

export interface LocalDnssecOptions {
  /** The resolver to ask; `DEFAULT_RESOLVER` when blank. */
  nameServer?: string;
  transport?: "UDP" | "TLS";
  tlsPort?: number;
  tlsServername?: string;
  allowSelfSignedCert?: boolean;
  timeoutMs?: number;
  now?: number;
  /** For specs: replaces the network. */
  querier?: Querier;
}

export interface LocalDnssecResult {
  validation: ChainValidation;
  /** The validated records, in the shape `DNSResolver.getRecord` returns; empty unless secure. */
  records: Record<string, { name: string; type: string; ttl: number; data: string }[]>;
}

export async function validateRecordLocally(
  host: string,
  recordType: string,
  options: LocalDnssecOptions = {},
): Promise<LocalDnssecResult> {
  const type = AllRecordTypes[recordType as keyof typeof AllRecordTypes];
  if (type === undefined) throw new Error(`unknown record type ${recordType}`);
  const nameserver = options.nameServer?.trim() || undefined;
  if (options.transport === "TLS" && !nameserver) {
    throw new Error("Name server is required for DNS-over-TLS queries");
  }
  const transport: TransportOptions = {
    nameserver: nameserver ?? DEFAULT_RESOLVER,
    transport: options.transport,
    port: options.transport === "TLS" ? options.tlsPort : undefined,
    tlsServername: options.tlsServername,
    allowSelfSignedCert: options.allowSelfSignedCert,
    timeoutMs: options.timeoutMs,
  };
  const validation = await validateChain(host, type, options.querier ?? createQuerier(transport), { now: options.now });
  return {
    validation,
    records: validation.secure
      ? {
          [recordType]: validation.answers.map((r) => ({
            name: r.name.replace(/\.$/, "") || ".",
            type: recordType,
            ttl: r.ttl,
            data: rdataToText(r),
          })),
        }
      : {},
  };
}

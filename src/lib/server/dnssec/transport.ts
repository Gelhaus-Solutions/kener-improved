/**
 * Sends the validator's queries (DO and CD set) to one recursive resolver:
 * UDP falling back to TCP when the answer is truncated, or DNS-over-TLS.
 * Every response must carry the query's random id and question.
 */
import dgram from "node:dgram";
import net from "node:net";
import tls from "node:tls";
import { randomInt } from "node:crypto";
import { buildQuery, canonicalName, parseMessage, type DnsMessage } from "./wire.js";
import type { Querier } from "./validate.js";

export interface TransportOptions {
  nameserver: string;
  transport?: "UDP" | "TLS";
  /** Port for UDP/TCP (53) or DNS-over-TLS (853). */
  port?: number;
  tlsServername?: string;
  allowSelfSignedCert?: boolean;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 3000;

function checkResponse(message: DnsMessage, id: number, name: string, type: number): DnsMessage {
  if (message.id !== id) throw new Error("response id does not match the query");
  const q = message.question;
  if (!q || q.type !== type || q.name !== canonicalName(name)) {
    throw new Error("response question does not match the query");
  }
  return message;
}

function queryUdp(query: Buffer, host: string, port: number, timeoutMs: number, accept: (m: Buffer) => boolean) {
  return new Promise<Buffer>((resolve, reject) => {
    const socket = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
    const timer = setTimeout(
      () => finish(new Error(`no answer from ${host}:${port} within ${timeoutMs} ms`)),
      timeoutMs,
    );
    const finish = (error: Error | null, data?: Buffer) => {
      clearTimeout(timer);
      socket.close();
      if (error) reject(error);
      else resolve(data!);
    };
    socket.on("error", (error) => finish(error));
    socket.on("message", (data) => {
      // A datagram that is not the answer (late or spoofed) is ignored, not fatal.
      if (accept(data)) finish(null, data);
    });
    socket.send(query, port, host);
  });
}

function queryStream(query: Buffer, connect: () => net.Socket, ready: string, label: string, timeoutMs: number) {
  return new Promise<Buffer>((resolve, reject) => {
    const socket = connect();
    let received = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error(`no answer from ${label} within ${timeoutMs} ms`)), timeoutMs);
    const finish = (error: Error | null, data?: Buffer) => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(data!);
    };
    const prefix = Buffer.alloc(2);
    prefix.writeUInt16BE(query.length, 0);
    socket.on(ready, () => socket.write(Buffer.concat([prefix, query])));
    socket.on("error", (error) => finish(error));
    socket.on("close", () => finish(new Error(`${label} closed the connection before answering`)));
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (received.length >= 2 && received.length >= received.readUInt16BE(0) + 2) {
        finish(null, received.subarray(2, 2 + received.readUInt16BE(0)));
      }
    });
  });
}

/** A querier bound to one resolver, for `validateChain`. */
export function createQuerier(options: TransportOptions): Querier {
  const host = options.nameserver.trim();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const useTls = options.transport === "TLS";
  const port = options.port ?? (useTls ? 853 : 53);

  return async (name: string, type: number): Promise<DnsMessage> => {
    const id = randomInt(0, 0x10000);
    const query = buildQuery(name, type, id, { checkingDisabled: true });
    const tcp = () =>
      queryStream(query, () => net.connect({ host, port }), "connect", `${host}:${port} (TCP)`, timeoutMs);

    if (useTls) {
      const servername = options.tlsServername?.trim() || (net.isIP(host) ? undefined : host);
      const raw = await queryStream(
        query,
        () => tls.connect({ host, port, servername, rejectUnauthorized: !options.allowSelfSignedCert }),
        "secureConnect",
        `${host}:${port} (DNS-over-TLS)`,
        timeoutMs,
      );
      return checkResponse(parseMessage(raw), id, name, type);
    }

    let datagram: Buffer;
    try {
      datagram = await queryUdp(
        query,
        host,
        port,
        timeoutMs,
        (data) => data.length >= 2 && data.readUInt16BE(0) === id,
      );
    } catch {
      // A lost or dropped datagram (large DNSKEY sets are often fragmented): ask once more over TCP.
      return checkResponse(parseMessage(await tcp()), id, name, type);
    }
    const message = checkResponse(parseMessage(datagram), id, name, type);
    if (!message.tc) return message;
    return checkResponse(parseMessage(await tcp()), id, name, type);
  };
}

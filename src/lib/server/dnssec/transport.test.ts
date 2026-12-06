import { afterEach, describe, expect, it } from "vitest";
import dgram from "node:dgram";
import net from "node:net";
import { once } from "node:events";
import { createQuerier } from "./transport";
import { TYPE, encodeName } from "./wire";

/** An answer to `query` with one A record; flags and question can be bent for the failure cases. */
function reply(query: Buffer, options: { tc?: boolean; id?: number; qname?: string } = {}): Buffer {
  const header = Buffer.from(query.subarray(0, 12));
  header.writeUInt16BE(options.id ?? query.readUInt16BE(0), 0);
  header[2] = 0x81 | (options.tc ? 0x02 : 0);
  header[3] = 0x80 | (query[3] & 0x10);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(options.tc ? 0 : 1, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  const qnameEnd = query.indexOf(0, 12) + 1;
  const question = options.qname
    ? Buffer.concat([encodeName(options.qname), query.subarray(qnameEnd, qnameEnd + 4)])
    : query.subarray(12, qnameEnd + 4);
  if (options.tc) return Buffer.concat([header, question]);
  const answer = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 1]);
  return Buffer.concat([header, question, answer]);
}

const closers: (() => void)[] = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});

async function udpServer(handle: (query: Buffer, send: (b: Buffer) => void) => void): Promise<number> {
  const socket = dgram.createSocket("udp4");
  socket.on("message", (query, peer) => handle(query, (b) => socket.send(b, peer.port, peer.address)));
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  closers.push(() => socket.close());
  return socket.address().port;
}

async function tcpServer(port: number, handle: (query: Buffer) => Buffer | null): Promise<string[]> {
  const seen: string[] = [];
  const server = net.createServer((conn) => {
    conn.on("data", (data: Buffer) => {
      const query = data.subarray(2, 2 + data.readUInt16BE(0));
      seen.push(query.toString("hex"));
      const out = handle(query);
      if (!out) return conn.destroy();
      const prefix = Buffer.alloc(2);
      prefix.writeUInt16BE(out.length, 0);
      // Split the answer to exercise reassembly.
      conn.write(Buffer.concat([prefix, out.subarray(0, 5)]));
      setTimeout(() => conn.write(out.subarray(5)), 5);
    });
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  closers.push(() => server.close());
  return seen;
}

describe("createQuerier", () => {
  it("asks over UDP with DO and CD set and parses the answer", async () => {
    let received: Buffer | undefined;
    const port = await udpServer((query, send) => {
      received = query;
      send(reply(query));
    });
    const message = await createQuerier({ nameserver: "127.0.0.1", port })("Example.com", TYPE.A);
    expect(message.answers.map((r) => [...r.rdata])).toEqual([[192, 0, 2, 1]]);
    expect(received![3] & 0x10).toBe(0x10);
    expect(received!.readUInt16BE(received!.length - 4) & 0x8000).toBe(0x8000);
  });

  it("ignores a datagram with another id and waits for the real answer", async () => {
    const port = await udpServer((query, send) => {
      send(reply(query, { id: query.readUInt16BE(0) ^ 0xffff }));
      setTimeout(() => send(reply(query)), 10);
    });
    const message = await createQuerier({ nameserver: "127.0.0.1", port })("example.com", TYPE.A);
    expect(message.answers).toHaveLength(1);
  });

  it("rejects an answer to a different question", async () => {
    const port = await udpServer((query, send) => send(reply(query, { qname: "evil.example" })));
    await expect(createQuerier({ nameserver: "127.0.0.1", port })("example.com", TYPE.A)).rejects.toThrow(
      /question does not match/,
    );
  });

  it("repeats a truncated answer over TCP", async () => {
    const port = await udpServer((query, send) => send(reply(query, { tc: true })));
    const seen = await tcpServer(port, (query) => reply(query));
    const message = await createQuerier({ nameserver: "127.0.0.1", port })("example.com", TYPE.A);
    expect(message.tc).toBe(false);
    expect(message.answers).toHaveLength(1);
    expect(seen).toHaveLength(1);
  });

  it("falls back to TCP when UDP stays silent", async () => {
    const port = await udpServer(() => {});
    await tcpServer(port, (query) => reply(query));
    const message = await createQuerier({ nameserver: "127.0.0.1", port, timeoutMs: 100 })("example.com", TYPE.A);
    expect(message.answers).toHaveLength(1);
  });

  it("fails when neither UDP nor TCP answers", async () => {
    const port = await udpServer(() => {});
    await tcpServer(port, () => null);
    await expect(
      createQuerier({ nameserver: "127.0.0.1", port, timeoutMs: 100 })("example.com", TYPE.A),
    ).rejects.toThrow(/closed the connection|no answer/);
  });
});

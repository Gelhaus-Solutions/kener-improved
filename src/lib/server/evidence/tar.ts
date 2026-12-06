/**
 * A minimal USTAR writer and reader (J5).
 *
 * The evidence archive is a `.tar.gz` because nothing in the dependency tree
 * writes a zip and an archive is not worth a new dependency. Every tool an
 * auditor owns reads tar, and the format is simple enough that the reader the
 * `verify` command needs is the same size as this writer.
 *
 * Names are limited to 100 bytes and ASCII, which is what the bundle uses. A
 * longer or non-ASCII name throws rather than being truncated into a collision.
 */

const BLOCK = 512;

export interface TarEntry {
  name: string;
  size: number;
  /** UTC seconds. */
  mtime: number;
  /** The bytes, exactly `size` of them. */
  read: () => AsyncIterable<Uint8Array>;
}

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, "0") + "\0";
}

function header(entry: TarEntry): Buffer {
  if (!/^[\x20-\x7e]+$/.test(entry.name) || Buffer.byteLength(entry.name) > 100) {
    throw new Error(`Cannot archive "${entry.name}": names are ASCII and at most 100 bytes.`);
  }
  const block = Buffer.alloc(BLOCK);
  block.write(entry.name, 0, "ascii");
  block.write(octal(0o644, 8), 100, "ascii");
  block.write(octal(0, 8), 108, "ascii");
  block.write(octal(0, 8), 116, "ascii");
  block.write(octal(entry.size, 12), 124, "ascii");
  block.write(octal(entry.mtime, 12), 136, "ascii");
  block.write("        ", 148, "ascii");
  block.write("0", 156, "ascii");
  block.write("ustar\0", 257, "ascii");
  block.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return block;
}

/** The archive as chunks. Fails if an entry yields a different number of bytes than it declared. */
export async function* tarStream(entries: TarEntry[]): AsyncGenerator<Buffer> {
  for (const entry of entries) {
    yield header(entry);
    let written = 0;
    for await (const chunk of entry.read()) {
      written += chunk.byteLength;
      yield Buffer.from(chunk);
    }
    if (written !== entry.size) {
      throw new Error(`"${entry.name}" changed while it was archived: expected ${entry.size} bytes, read ${written}.`);
    }
    const pad = (BLOCK - (entry.size % BLOCK)) % BLOCK;
    if (pad > 0) yield Buffer.alloc(pad);
  }
  yield Buffer.alloc(BLOCK * 2);
}

export interface TarSink {
  start(name: string, size: number): void;
  data(chunk: Buffer): void;
  end(name: string): void;
}

/**
 * Parses an archive as it arrives, calling the sink per entry. Holds at most one
 * block of input, so a verify of a multi-gigabyte archive stays flat.
 */
export class TarReader {
  private pending: Buffer = Buffer.alloc(0);
  private current: { name: string; remaining: number; pad: number } | null = null;
  private finished = false;

  constructor(private readonly sink: TarSink) {}

  push(chunk: Buffer): void {
    if (this.finished) return;
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    for (;;) {
      if (this.current === null) {
        if (this.pending.length < BLOCK) return;
        const block = this.pending.subarray(0, BLOCK);
        this.pending = this.pending.subarray(BLOCK);
        if (block.every((byte) => byte === 0)) {
          this.finished = true;
          return;
        }
        const name = block.toString("ascii", 0, 100).replace(/\0.*$/s, "");
        const size = parseInt(block.toString("ascii", 124, 136).replace(/\0.*$/s, "").trim() || "0", 8);
        if (!Number.isFinite(size)) throw new Error(`Corrupt archive header for "${name}".`);
        this.current = { name, remaining: size, pad: (BLOCK - (size % BLOCK)) % BLOCK };
        this.sink.start(name, size);
        if (size === 0) this.close();
        continue;
      }
      if (this.current.remaining > 0) {
        if (this.pending.length === 0) return;
        const take = Math.min(this.current.remaining, this.pending.length);
        this.sink.data(this.pending.subarray(0, take));
        this.pending = this.pending.subarray(take);
        this.current.remaining -= take;
        if (this.current.remaining > 0) return;
      }
      if (this.pending.length < this.current.pad) return;
      this.pending = this.pending.subarray(this.current.pad);
      this.close();
    }
  }

  private close(): void {
    if (this.current === null) return;
    this.sink.end(this.current.name);
    this.current = null;
  }

  /** True once the end-of-archive marker was read. A truncated archive never gets there. */
  get complete(): boolean {
    return this.finished;
  }
}

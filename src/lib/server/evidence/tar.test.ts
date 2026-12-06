import { describe, expect, it } from "vitest";
import { TarReader, tarStream, type TarEntry } from "./tar.js";

function entry(name: string, text: string, declared = Buffer.byteLength(text)): TarEntry {
  return {
    name,
    size: declared,
    mtime: 1_700_000_000,
    read: async function* () {
      yield Buffer.from(text);
    },
  };
}

async function collect(entries: TarEntry[]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of tarStream(entries)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function read(archive: Buffer, chunk = archive.length): { files: Map<string, string>; complete: boolean } {
  const files = new Map<string, Buffer[]>();
  let current = "";
  const reader = new TarReader({
    start(name) {
      current = name;
      files.set(name, []);
    },
    data(c) {
      files.get(current)!.push(Buffer.from(c));
    },
    end() {},
  });
  for (let i = 0; i < archive.length; i += chunk) reader.push(archive.subarray(i, i + chunk));
  return {
    files: new Map([...files].map(([name, parts]) => [name, Buffer.concat(parts).toString()])),
    complete: reader.complete,
  };
}

describe("tar", () => {
  it("round-trips files of awkward sizes, including empty and block-aligned ones", async () => {
    const aligned = "x".repeat(512);
    const archive = await collect([
      entry("a.txt", "hello"),
      entry("empty.csv", ""),
      entry("b.csv", aligned),
      entry("c", "y".repeat(513)),
    ]);
    expect(archive.length % 512).toBe(0);
    const out = read(archive);
    expect(out.complete).toBe(true);
    expect(out.files.get("a.txt")).toBe("hello");
    expect(out.files.get("empty.csv")).toBe("");
    expect(out.files.get("b.csv")).toBe(aligned);
    expect(out.files.get("c")).toBe("y".repeat(513));
  });

  it("reads the same archive when it arrives in small odd chunks", async () => {
    const archive = await collect([entry("a.txt", "hello world"), entry("b.txt", "z".repeat(1500))]);
    const out = read(archive, 7);
    expect(out.files.get("a.txt")).toBe("hello world");
    expect(out.files.get("b.txt")).toBe("z".repeat(1500));
    expect(out.complete).toBe(true);
  });

  it("is readable by the system tar", async () => {
    const { execFileSync } = await import("node:child_process");
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tar-test-"));
    try {
      fs.writeFileSync(path.join(dir, "a.tar"), await collect([entry("hello.txt", "hi there")]));
      const listing = execFileSync("tar", ["-tvf", path.join(dir, "a.tar")]).toString();
      expect(listing).toContain("hello.txt");
      execFileSync("tar", ["-xf", path.join(dir, "a.tar"), "-C", dir]);
      expect(fs.readFileSync(path.join(dir, "hello.txt"), "utf8")).toBe("hi there");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a truncated archive as incomplete", async () => {
    const archive = await collect([entry("a.txt", "hello")]);
    expect(read(archive.subarray(0, archive.length - 1024)).complete).toBe(false);
  });

  it("refuses a name it would have to truncate or mangle", async () => {
    await expect(collect([entry("x".repeat(101), "a")])).rejects.toThrow(/at most 100 bytes/);
    await expect(collect([entry("é.txt", "a")])).rejects.toThrow(/ASCII/);
  });

  it("fails when a file changes size while it is archived", async () => {
    await expect(collect([entry("a.txt", "hello", 99)])).rejects.toThrow(/changed while it was archived/);
  });
});

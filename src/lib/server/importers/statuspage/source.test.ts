import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchStatuspage, readExportFile, type FetchLike } from "./source.js";
import { ImportInputError } from "./normalise.js";

function api(routes: Record<string, unknown[] | unknown>, seen: Array<{ url: string; auth: string }> = []): FetchLike {
  return async (url, init) => {
    seen.push({ url, auth: init.headers.Authorization });
    const path = new URL(url).pathname.replace("/v1/pages/pg1", "") || "/";
    if (!(path in routes)) return { ok: false, status: 404, json: async () => ({}) };
    const body = routes[path];
    if (!Array.isArray(body)) return { ok: true, status: 200, json: async () => body };
    const page = Number(new URL(url).searchParams.get("page") ?? "1");
    return { ok: true, status: 200, json: async () => body.slice((page - 1) * 100, page * 100) };
  };
}

const routes = {
  "/": { id: "pg1", name: "Acme" },
  "/components": [{ id: "c1", name: "API" }],
  "/component-groups": [],
  "/incidents": Array.from({ length: 130 }, (_, i) => ({ id: `i${i}`, name: `n${i}` })),
  "/incidents/scheduled": [{ id: "m1", name: "Window", scheduled_for: "2026-01-01T00:00:00Z" }],
};

describe("fetchStatuspage", () => {
  it("reads every page of a long list and sends the key as the OAuth header", async () => {
    const seen: Array<{ url: string; auth: string }> = [];
    const raw = (await fetchStatuspage("KEY", "pg1", api(routes, seen))) as {
      incidents: unknown[];
      scheduled_maintenances: unknown[];
    };
    expect(raw.incidents).toHaveLength(130);
    expect(raw.scheduled_maintenances).toHaveLength(1);
    expect(seen.every((s) => s.auth === "OAuth KEY")).toBe(true);
    expect(seen.every((s) => s.url.startsWith("https://api.statuspage.io/v1/pages/pg1"))).toBe(true);
    expect(seen.filter((s) => s.url.includes("/incidents?")).length).toBe(2);
  });

  it("names a refused key without echoing it", async () => {
    const refuse: FetchLike = async () => ({ ok: false, status: 401, json: async () => ({}) });
    const error = await fetchStatuspage("SECRET-KEY", "pg1", refuse).catch((e) => e);
    expect(error).toBeInstanceOf(ImportInputError);
    expect(error.message).toContain("401");
    expect(error.message).not.toContain("SECRET-KEY");
  });

  it("refuses a page id that could change the URL", async () => {
    await expect(fetchStatuspage("KEY", "pg1/../x", api(routes))).rejects.toThrow(/letters and digits/);
  });
});

describe("readExportFile", () => {
  it("reads a saved export and says plainly when it cannot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "statuspage-"));
    const good = join(dir, "export.json");
    await writeFile(good, JSON.stringify({ components: [{ id: "c1", name: "API" }] }));
    expect((await readExportFile(good)).data.components).toHaveLength(1);

    const bad = join(dir, "bad.json");
    await writeFile(bad, "{nope");
    await expect(readExportFile(bad)).rejects.toThrow(/not valid JSON/);
    await expect(readExportFile(join(dir, "missing.json"))).rejects.toThrow(/Cannot read/);
  });
});

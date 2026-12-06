import { describe, expect, it } from "vitest";
import { applyPlan } from "./apply.js";
import type { ConfigClient } from "./client.js";
import { parseDeclaration } from "./declaration.js";
import { buildPlan, driftOf, hasChanges, MASKED_SECRET, type Live, type LiveMonitor, type LivePage } from "./plan.js";

/**
 * A Kener as the v4 API behaves for this purpose: PATCH merges type_data at the top level, secrets read back
 * masked, a page's monitors are replaced whole, and managed fields are only set through the API body.
 */
class FakeKener implements ConfigClient {
  monitors = new Map<string, LiveMonitor>();
  pages = new Map<string, LivePage>();
  sent: string[] = [];

  async live(): Promise<Live> {
    const mask = (m: LiveMonitor): LiveMonitor => {
      const data = { ...((m.type_data as Record<string, unknown>) ?? {}) };
      if (data.headers) data.headers = (data.headers as { key: string }[]).map((h) => ({ ...h, value: MASKED_SECRET }));
      return { ...m, type_data: data };
    };
    return {
      monitors: [...this.monitors.values()].map(mask),
      pages: [...this.pages.values()].map((p) => structuredClone(p)),
    };
  }
  async createMonitor(body: Record<string, unknown>) {
    this.sent.push(`POST monitor ${body.tag}`);
    this.monitors.set(body.tag as string, { monitor_type: "API", ...body } as LiveMonitor);
  }
  async updateMonitor(tag: string, body: Record<string, unknown>) {
    this.sent.push(`PATCH monitor ${tag}`);
    const old = this.monitors.get(tag)!;
    const typeData = body.type_data ? { ...(old.type_data as object), ...(body.type_data as object) } : old.type_data;
    this.monitors.set(tag, { ...old, ...body, type_data: typeData } as LiveMonitor);
  }
  async deleteMonitor(tag: string) {
    this.sent.push(`DELETE monitor ${tag}`);
    this.monitors.delete(tag);
  }
  async createPage(body: Record<string, unknown>) {
    this.sent.push(`POST page ${body.page_path}`);
    this.writePage(body.page_path as string, body);
  }
  async updatePage(path: string, body: Record<string, unknown>) {
    this.sent.push(`PATCH page ${path}`);
    this.writePage(path, body);
  }
  async deletePage(path: string) {
    this.sent.push(`DELETE page ${path}`);
    this.pages.delete(path);
  }
  private writePage(path: string, body: Record<string, unknown>) {
    const { monitors, ...rest } = body;
    const old = this.pages.get(path) ?? ({ page_path: path } as LivePage);
    const list = (monitors as string[] | undefined)?.map((monitor_tag, position) => ({ monitor_tag, position }));
    this.pages.set(path, { ...old, ...rest, ...(list ? { monitors: list } : {}) } as LivePage);
  }
}

const file = (extra = "") => `
monitors:
  - tag: web
    name: Web
    monitor_type: API
    type_data:
      url: https://example.com
      headers: [{ key: Authorization, value: Bearer one }]
  - tag: db
    name: DB
    monitor_type: TCP
    type_data: { hosts: [{ type: IP4, host: 10.0.0.1, port: 5432, timeout: 1000 }] }
groups:
  - tag: core
    name: Core
    type_data: { monitors: [{ tag: web, weight: 0.5 }, { tag: db, weight: 0.5 }] }
pages:
  - { page_path: status, page_title: Status, page_header: Status, monitors: [core, web] }
${extra}`;

async function sync(kener: FakeKener, text: string, orphans: "report" | "prune" | "release" = "report") {
  const plan = buildPlan(parseDeclaration(text), await kener.live(), orphans);
  expect(plan.problems).toEqual([]);
  kener.sent = [];
  const result = await applyPlan(plan, kener);
  expect(result.failed).toBeUndefined();
  return plan;
}

describe("apply, then apply again", () => {
  it("builds the whole file from nothing and finds nothing to do the second time", async () => {
    const kener = new FakeKener();
    await sync(kener, file());
    expect(kener.sent).toEqual(["POST monitor web", "POST monitor db", "POST monitor core", "POST page status"]);

    const again = buildPlan(parseDeclaration(file()), await kener.live());
    expect(hasChanges(again)).toBe(false);
    expect(driftOf(again)).toEqual([]);
  });

  it("sends only the monitor whose declaration changed, and a rotated secret too", async () => {
    const kener = new FakeKener();
    await sync(kener, file());
    await sync(kener, file().replace("Bearer one", "Bearer two"));
    expect(kener.sent).toEqual(["PATCH monitor web"]);
    expect(
      hasChanges(buildPlan(parseDeclaration(file().replace("Bearer one", "Bearer two")), await kener.live())),
    ).toBe(false);
  });

  it("finds an edit behind the file as drift, and apply puts it back", async () => {
    const kener = new FakeKener();
    await sync(kener, file());
    kener.monitors.get("db")!.name = "Renamed in the database";
    const plan = buildPlan(parseDeclaration(file()), await kener.live());
    expect(driftOf(plan).map((i) => i.key)).toEqual(["db"]);
    await sync(kener, file());
    expect(kener.monitors.get("db")!.name).toBe("DB");
    expect(driftOf(buildPlan(parseDeclaration(file()), await kener.live()))).toEqual([]);
  });

  it("takes over a monitor the dashboard made, leaving its other settings", async () => {
    const kener = new FakeKener();
    kener.monitors.set("web", {
      tag: "web",
      name: "Old",
      monitor_type: "API",
      description: "kept",
      type_data: { url: "http://old" },
    });
    await sync(kener, file());
    const web = kener.monitors.get("web")!;
    expect(web).toMatchObject({ name: "Web", description: "kept", managed_by: "config" });
    expect(web.type_data).toMatchObject({ url: "https://example.com" });
  });

  it("keeps what the file dropped, then prunes it only when asked", async () => {
    const kener = new FakeKener();
    await sync(kener, file());
    const smaller = file()
      .replace(/  - tag: db[\s\S]*?\n(?=groups:)/, "")
      .replace(", { tag: db, weight: 0.5 }", "");
    await sync(kener, smaller);
    expect(kener.monitors.has("db")).toBe(true);
    await sync(kener, smaller, "prune");
    expect(kener.sent).toEqual(["DELETE monitor db"]);
    expect(kener.monitors.has("db")).toBe(false);
  });

  it("never touches what the dashboard owns, whatever the mode", async () => {
    const kener = new FakeKener();
    kener.monitors.set("mine", { tag: "mine", name: "Mine", monitor_type: "API" });
    kener.pages.set("mine", { page_path: "mine" });
    await sync(kener, file(), "prune");
    expect(kener.monitors.has("mine")).toBe(true);
    expect(kener.pages.has("mine")).toBe(true);
    expect(kener.sent.some((s) => s.includes("mine"))).toBe(false);
  });
});

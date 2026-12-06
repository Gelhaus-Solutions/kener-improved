import { describe, expect, it } from "vitest";
import { runStatuspageImport, normaliseStatuspage, type RunOptions } from "./index.js";
import type { ImportStore, ImportWriter, StoredRef } from "./apply.js";
import { equalWeights } from "./weights.js";
import fixture from "./fixtures/export.json";

const { data } = normaliseStatuspage(fixture);

/** An in-memory Kener: what the writer would have created, and what the store remembers. */
function world() {
  const state = {
    monitors: new Map<string, { kind: string; members?: string[] }>(),
    incidents: new Map<number, { title: string; components: string[]; comments: number; timeline: boolean }>(),
    maintenances: new Map<number, { title: string; updates: number; components: string[] }>(),
    pages: new Map<string, number>(),
    pageMonitors: new Set<string>(),
    refs: [] as StoredRef[],
    nextId: 100,
    failOn: new Set<string>(),
    calls: [] as string[],
  };
  const writer: ImportWriter = {
    async monitorExists(tag) {
      return state.monitors.has(tag);
    },
    async incidentExists(id) {
      return state.incidents.has(id);
    },
    async maintenanceExists(id) {
      return state.maintenances.has(id);
    },
    async createComponent(m) {
      state.calls.push(`component:${m.tag}`);
      if (state.failOn.has(m.tag)) throw new Error("tag taken");
      state.monitors.set(m.tag, { kind: "component" });
    },
    async createGroup(m, memberTags) {
      state.calls.push(`group:${m.tag}`);
      state.monitors.set(m.tag, { kind: "group", members: memberTags });
    },
    async ensurePage(page) {
      const existing = state.pages.get(page.path);
      if (existing) return { id: existing, created: false };
      state.pages.set(page.path, ++state.nextId);
      return { id: state.nextId, created: true };
    },
    async addToPage(pageId, tag) {
      const key = `${pageId}:${tag}`;
      if (state.pageMonitors.has(key)) return false;
      state.pageMonitors.add(key);
      return true;
    },
    async backfillIncident(incident, tags) {
      state.calls.push(`incident:${incident.external_id}`);
      const id = ++state.nextId;
      state.incidents.set(id, {
        title: incident.title,
        components: incident.components.map((c) => tags.get(c.external_id)!),
        comments: incident.comments.length,
        timeline: incident.write_timeline,
      });
      return { incident_id: id };
    },
    async createMaintenance(m, tags) {
      state.calls.push(`maintenance:${m.external_id}`);
      const id = ++state.nextId;
      state.maintenances.set(id, {
        title: m.title,
        updates: m.updates.length,
        components: m.components.map((c) => tags.get(c)!),
      });
      return { maintenance_id: id };
    },
  };
  const store: ImportStore = {
    async listRefs() {
      return state.refs.map((r) => ({ ...r }));
    },
    async addRef(ref) {
      if (!state.refs.some((r) => r.kind === ref.kind && r.external_id === ref.external_id)) state.refs.push(ref);
    },
    async removeRef(kind, externalId) {
      state.refs = state.refs.filter((r) => !(r.kind === kind && r.external_id === externalId));
    },
  };
  return { state, writer, store };
}

function run(w: ReturnType<typeof world>, overrides: Partial<RunOptions> = {}) {
  return runStatuspageImport({
    data,
    apply: true,
    tagPrefix: "",
    existingTags: new Set(w.state.monitors.keys()),
    limits: { maxWindowSeconds: 90 * 86400, maxRows: 100_000 },
    writer: w.writer,
    store: w.store,
    ...overrides,
  });
}

describe("a dry run", () => {
  it("writes nothing and names what an apply would do and what it cannot carry over", async () => {
    const w = world();
    const outcome = await run(w, { apply: false });
    expect(w.state.calls).toEqual([]);
    expect(w.state.refs).toEqual([]);
    expect(w.state.pages.size).toBe(0);
    expect(outcome.report).toContain("dry run");
    expect(outcome.report).toContain("components   5 to create, 0 already imported");
    expect(outcome.report).toContain("incidents    2 to create");
    expect(outcome.report).toContain("Not imported");
    expect(outcome.report).toContain("subscribers 3: not imported");
    expect(outcome.report).toContain("Database failover (i3)");
    expect(outcome.report).toContain("Imported with less than the source held");
  });
});

describe("an apply", () => {
  it("creates monitors, then the group over them, the page, incidents and maintenance", async () => {
    const w = world();
    const outcome = await run(w);
    expect(outcome.ok).toBe(true);
    expect(w.state.calls).toEqual([
      "component:api",
      "component:web-app",
      "component:billing-portal",
      "component:legacy-mail",
      "component:billing-portal-2",
      "group:core",
      "incident:i1",
      "incident:i2",
      "maintenance:m1",
    ]);
    expect(w.state.monitors.get("core")).toEqual({ kind: "group", members: ["api", "web-app"] });
    expect([...w.state.incidents.values()].map((i) => i.components)).toEqual([["api"], ["billing-portal"]]);
    expect([...w.state.maintenances.values()][0]).toMatchObject({ updates: 3, components: ["api", "web-app"] });
    expect(w.state.pageMonitors.size).toBe(6);
    expect(outcome.result?.page?.created).toBe(true);
    expect(w.state.refs).toHaveLength(6 + 2 + 1);
  });

  it("adds nothing the second time", async () => {
    const w = world();
    await run(w);
    const before = w.state.calls.length;
    const again = await run(w);
    expect(w.state.calls.length).toBe(before);
    expect(again.result?.created).toEqual({ components: 0, groups: 0, incidents: 0, maintenances: 0, page_links: 0 });
    expect(again.report).toContain("components   0 to create, 5 already imported");
    expect(w.state.incidents.size).toBe(2);
  });

  it("recreates a row an operator deleted, and leaves the rest alone", async () => {
    const w = world();
    await run(w);
    w.state.monitors.delete("web-app");
    const [firstIncident] = [...w.state.incidents.keys()];
    w.state.incidents.delete(firstIncident);
    const again = await run(w);
    expect(again.result?.created).toMatchObject({ components: 1, incidents: 1, groups: 0 });
    expect(w.state.monitors.has("web-app")).toBe(true);
    expect(w.state.incidents.size).toBe(2);
    expect(w.state.refs.filter((r) => r.kind === "component")).toHaveLength(5);
  });

  it("carries on past a failing row, reports it, and picks it up on the next run", async () => {
    const w = world();
    w.state.failOn.add("api");
    const outcome = await run(w);
    expect(outcome.ok).toBe(false);
    const failed = outcome.result!.failed.map((f) => `${f.kind}:${f.subject}`);
    expect(failed).toEqual([
      "component:API",
      "group:Core",
      "incident:Elevated API errors",
      "maintenance:Database upgrade",
    ]);
    expect(w.state.monitors.has("web-app")).toBe(true);
    expect(w.state.incidents.size).toBe(1);
    expect(outcome.report).toContain("Failed (4)");

    w.state.failOn.clear();
    const retry = await run(w);
    expect(retry.ok).toBe(true);
    expect(retry.result?.created).toMatchObject({ components: 1, groups: 1, incidents: 1, maintenances: 1 });
  });

  it("reuses a page that already exists and adds only what is not on it", async () => {
    const w = world();
    w.state.pages.set("acmestatus", 7);
    w.state.pageMonitors.add("7:api");
    const outcome = await run(w);
    expect(outcome.result?.page).toEqual({ id: 7, created: false });
    expect(outcome.result?.created.page_links).toBe(5);
  });

  it("makes no page with page null", async () => {
    const w = world();
    const outcome = await run(w, { page: null });
    expect(outcome.result?.page).toBeNull();
    expect(w.state.pageMonitors.size).toBe(0);
  });
});

describe("equalWeights", () => {
  it("sums to one for any member count", () => {
    for (const n of [2, 3, 7, 11]) {
      const total = equalWeights(n).reduce((a, b) => a + b, 0);
      expect(Math.abs(total - 1)).toBeLessThan(1e-9);
    }
  });
});

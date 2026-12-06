import { describe, expect, it, vi } from "vitest";
import { applyPlan } from "./apply.js";
import type { ConfigClient } from "./client.js";
import { parseDeclaration } from "./declaration.js";
import { buildPlan } from "./plan.js";

const calls: string[] = [];
const client = (failOn?: string): ConfigClient => {
  const rec = (name: string) =>
    vi.fn(async (key: unknown) => {
      const id = `${name} ${typeof key === "string" ? key : ((key as { tag?: string; page_path?: string }).tag ?? (key as { page_path?: string }).page_path)}`;
      if (id === failOn) throw new Error("boom");
      calls.push(id);
    });
  return {
    live: vi.fn(),
    createMonitor: rec("createMonitor"),
    updateMonitor: rec("updateMonitor"),
    deleteMonitor: rec("deleteMonitor"),
    createPage: rec("createPage"),
    updatePage: rec("updatePage"),
    deletePage: rec("deletePage"),
  } as unknown as ConfigClient;
};

const decl = parseDeclaration(`
monitors:
  - { tag: a, name: A }
groups:
  - { tag: g, name: G, type_data: { monitors: [{ tag: a, weight: 1 }] } }
pages:
  - { page_path: p, page_title: P, page_header: P, monitors: [g] }
`);

describe("applyPlan", () => {
  it("sends the plan in order: monitors, groups, pages, then removals pages first", async () => {
    calls.length = 0;
    const live = {
      monitors: [{ tag: "gone", monitor_type: "API", managed_by: "config" }],
      pages: [{ page_path: "gonep", managed_by: "config" }],
    };
    const result = await applyPlan(buildPlan(decl, live, "prune"), client());
    expect(calls).toEqual([
      "createMonitor a",
      "createMonitor g",
      "createPage p",
      "deletePage gonep",
      "deleteMonitor gone",
    ]);
    expect(result.failed).toBeUndefined();
  });

  it("stops at the first failure and says what was not tried", async () => {
    calls.length = 0;
    const result = await applyPlan(buildPlan(decl, { monitors: [], pages: [] }), client("createMonitor g"));
    expect(calls).toEqual(["createMonitor a"]);
    expect(result.failed).toMatchObject({ message: "boom", item: { key: "g" } });
    expect(result.skipped.map((i) => i.key)).toEqual(["p"]);
  });

  it("does nothing for a plan with nothing to do, and for orphans it only reports", async () => {
    calls.length = 0;
    const live = { monitors: [{ tag: "x", monitor_type: "API", managed_by: "config" }], pages: [] };
    const result = await applyPlan(buildPlan(parseDeclaration("monitors: []\n"), live), client());
    expect(calls).toEqual([]);
    expect(result.done).toEqual([]);
  });
});

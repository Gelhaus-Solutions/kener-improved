import { describe, expect, it } from "vitest";
import { parseDeclaration, type Declaration } from "./declaration.js";
import { buildPlan, driftOf, hasChanges, hashDeclaration, MASKED_SECRET, type Live, type LiveMonitor } from "./plan.js";
import { formatDrift, formatPlan, planJson } from "./report.js";

const decl = (text: string): Declaration => parseDeclaration(text);

const web = `
monitors:
  - tag: web
    name: Web
    monitor_type: API
    type_data:
      url: https://example.com
      headers: [{ key: Authorization, value: Bearer secret-token }]
`;

const liveWeb = (over: Partial<LiveMonitor> = {}): LiveMonitor => {
  const d = decl(web).monitors[0];
  return {
    tag: "web",
    name: "Web",
    monitor_type: "API",
    type_data: { url: "https://example.com", method: "GET", headers: [{ key: "Authorization", value: MASKED_SECRET }] },
    managed_by: "config",
    config_hash: hashDeclaration(d),
    ...over,
  };
};

const empty: Live = { monitors: [], pages: [] };
const find = (plan: ReturnType<typeof buildPlan>, key: string) => plan.items.find((i) => i.key === key)!;

describe("buildPlan: monitors", () => {
  it("creates what is missing, carrying the declaration and its hash", () => {
    const plan = buildPlan(decl(web), empty);
    const item = find(plan, "web");
    expect(item).toMatchObject({ action: "create", reason: "new", kind: "monitor" });
    expect(item.body).toMatchObject({ tag: "web", name: "Web", managed_by: "config", config_hash: item.hash });
  });

  it("is a no-op when the live monitor was applied from this file", () => {
    const plan = buildPlan(decl(web), { monitors: [liveWeb()], pages: [] });
    expect(find(plan, "web").action).toBe("noop");
    expect(hasChanges(plan)).toBe(false);
  });

  it("leaves alone what the file does not name: live keys outside the declaration are not drift", () => {
    const plan = buildPlan(decl(web), { monitors: [liveWeb({ description: "set in the dashboard" })], pages: [] });
    expect(hasChanges(plan)).toBe(false);
  });

  it("takes over an unmanaged monitor with the same tag and lists what differs", () => {
    const live = liveWeb({ managed_by: null, config_hash: null, name: "Old name" });
    const item = find(buildPlan(decl(web), { monitors: [live], pages: [] }), "web");
    expect(item.action).toBe("adopt");
    expect(item.changes).toEqual([{ field: "name", from: "Old name", to: "Web" }]);
    expect(item.body).toMatchObject({ managed_by: "config" });
    expect(item.body).not.toHaveProperty("tag");
  });

  it("calls a changed file `changed` and a live edit behind the file `drifted`", () => {
    const edited = decl(web.replace("https://example.com", "https://example.org"));
    const changed = find(buildPlan(edited, { monitors: [liveWeb()], pages: [] }), "web");
    expect(changed).toMatchObject({ action: "update", reason: "changed" });
    expect(changed.changes).toEqual([
      { field: "type_data.url", from: "https://example.com", to: "https://example.org" },
    ]);

    const behind = liveWeb({ name: "Renamed in the database" });
    const drifted = find(buildPlan(decl(web), { monitors: [behind], pages: [] }), "web");
    expect(drifted).toMatchObject({ action: "update", reason: "drifted" });
  });

  it("notices a changed secret through the hash though the API never shows it", () => {
    const rotated = decl(web.replace("secret-token", "new-token"));
    const item = find(buildPlan(rotated, { monitors: [liveWeb()], pages: [] }), "web");
    expect(item).toMatchObject({ action: "update", reason: "changed" });
    expect(item.changes).toEqual([{ field: "(secret values)" }]);
  });

  it("never shows a secret value, whether it differs or not", () => {
    const rotated = decl(web.replace("secret-token", "new-token"));
    const live = liveWeb({
      type_data: { url: "https://x", headers: [{ key: "Authorization", value: "plain-live-value" }] },
    });
    const plan = buildPlan(rotated, { monitors: [live], pages: [] });
    const shown = JSON.stringify([formatPlan(plan), planJson(plan)]);
    expect(shown).not.toContain("new-token");
    expect(shown).not.toContain("plain-live-value");
    expect(shown).not.toContain("secret-token");
  });

  it("clears a field the file sets to null, and treats null as matching an absent one", () => {
    const cleared = decl("monitors:\n  - tag: web\n    name: Web\n    description: null\n");
    expect(
      find(buildPlan(cleared, { monitors: [liveWeb({ description: "text", config_hash: "x" })], pages: [] }), "web")
        .changes,
    ).toEqual([{ field: "description", from: "text", to: null }]);
    const live = liveWeb({ config_hash: hashDeclaration(cleared.monitors[0]) });
    expect(hasChanges(buildPlan(cleared, { monitors: [live], pages: [] }))).toBe(false);
  });

  it("hashes the same declaration the same whatever the key order", () => {
    const a = decl("monitors:\n  - tag: a\n    name: A\n    type_data: { x: 1, y: 2 }\n").monitors[0];
    const b = decl("monitors:\n  - type_data: { y: 2, x: 1 }\n    name: A\n    tag: a\n").monitors[0];
    expect(hashDeclaration(a)).toBe(hashDeclaration(b));
    expect(hashDeclaration(a)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("buildPlan: groups and pages", () => {
  const text = `
monitors:
  - { tag: a, name: A }
  - { tag: b, name: B }
groups:
  - tag: g
    name: G
    type_data: { monitors: [{ tag: a, weight: 0.5 }, { tag: b, weight: 0.5 }] }
pages:
  - page_path: status
    page_title: S
    page_header: S
    monitors: [g, a]
`;

  it("orders monitors, then groups, then pages", () => {
    const plan = buildPlan(decl(text), empty);
    expect(plan.items.map((i) => `${i.kind}:${i.key}`)).toEqual(["monitor:a", "monitor:b", "group:g", "page:status"]);
    expect(plan.problems).toEqual([]);
  });

  it("refuses a group member or page monitor that exists nowhere", () => {
    const plan = buildPlan(
      decl(text.replace("tag: b, weight", "tag: nope, weight").replace("[g, a]", "[g, ghost]")),
      empty,
    );
    expect(plan.problems).toEqual([
      "group 'g': member 'nope' is neither declared nor on this Kener",
      "page 'status': monitor 'ghost' is neither declared nor on this Kener",
    ]);
  });

  it("accepts a member the dashboard owns on this Kener", () => {
    const live: Live = { monitors: [{ tag: "nope", monitor_type: "API" }], pages: [] };
    const plan = buildPlan(decl(text.replace("tag: b, weight", "tag: nope, weight")), live);
    expect(plan.problems).toEqual([]);
  });

  it("compares a page's monitors in their live order", () => {
    const d = decl(text);
    const live: Live = {
      monitors: [],
      pages: [
        {
          page_path: "status",
          page_title: "S",
          page_header: "S",
          managed_by: "config",
          config_hash: hashDeclaration(d.pages[0]),
          monitors: [
            { monitor_tag: "a", position: 1 },
            { monitor_tag: "g", position: 0 },
          ],
        },
      ],
    };
    expect(find(buildPlan(d, live), "status").action).toBe("noop");
    live.pages[0].monitors = [
      { monitor_tag: "a", position: 0 },
      { monitor_tag: "g", position: 1 },
    ];
    const drift = find(buildPlan(d, live), "status");
    expect(drift).toMatchObject({ action: "update", reason: "drifted" });
    expect(drift.changes[0]).toMatchObject({ field: "monitors", from: ["a", "g"], to: ["g", "a"] });
  });

  it("maps the home page's empty path to ~home and cannot create it", () => {
    const home = decl("pages:\n  - page_path: '~home'\n    page_title: T\n    page_header: H\n");
    const live: Live = {
      monitors: [],
      pages: [{ page_path: "", page_title: "T", page_header: "H", managed_by: null }],
    };
    expect(find(buildPlan(home, live), "~home").action).toBe("adopt");
    expect(buildPlan(home, empty).problems).toEqual(["page '~home': the home page does not exist on this Kener"]);
  });
});

describe("buildPlan: what the file no longer declares", () => {
  const live: Live = {
    monitors: [
      { tag: "old", monitor_type: "API", managed_by: "config" },
      { tag: "oldgroup", monitor_type: "GROUP", managed_by: "config" },
      { tag: "mine", monitor_type: "API", managed_by: null },
    ],
    pages: [
      { page_path: "old", managed_by: "config" },
      { page_path: "", managed_by: "config" },
      { page_path: "mine", managed_by: null },
    ],
  };
  const none = decl("monitors: []\n");

  it("keeps a managed resource the file dropped, and reports it as drift", () => {
    const plan = buildPlan(none, live);
    expect(plan.items.map((i) => `${i.action}:${i.kind}:${i.key}`)).toEqual([
      "keep:page:old",
      "release:page:~home",
      "keep:group:oldgroup",
      "keep:monitor:old",
    ]);
    expect(hasChanges(plan)).toBe(true);
    expect(driftOf(plan)).toHaveLength(4);
    expect(plan.unmanaged).toEqual({ monitors: 1, pages: 1 });
  });

  it("deletes them only on --prune, pages first and monitors last, and never the home page", () => {
    const plan = buildPlan(none, live, "prune");
    expect(plan.items.map((i) => `${i.action}:${i.key}`)).toEqual([
      "delete:old",
      "release:~home",
      "delete:oldgroup",
      "delete:old",
    ]);
    expect(plan.items.find((i) => i.action === "delete" && i.kind === "monitor")?.body).toBeUndefined();
  });

  it("hands them back to the dashboard on --release, and never touches the dashboard's own", () => {
    const plan = buildPlan(none, live, "release");
    expect(plan.items.every((i) => i.action === "release")).toBe(true);
    expect(plan.items.map((i) => i.key)).not.toContain("mine");
    expect(plan.items[0].body).toEqual({ managed_by: null });
  });

  it("does not count a page that pruning removes as a reason to refuse a group", () => {
    const plan = buildPlan(
      decl("groups:\n  - tag: g\n    name: G\n    type_data: { monitors: [{ tag: old, weight: 1 }] }\n"),
      live,
      "prune",
    );
    expect(plan.problems).toEqual(["group 'g': member 'old' is neither declared nor on this Kener"]);
  });
});

describe("report", () => {
  it("summarises, and says drift in words", () => {
    const behind = liveWeb({ name: "Renamed" });
    const plan = buildPlan(decl(web), { monitors: [behind], pages: [] });
    expect(formatPlan(plan)).toContain("edited behind the file");
    expect(formatDrift(plan)).toContain("1 differ from the last apply");
    const clean = buildPlan(decl(web), { monitors: [liveWeb()], pages: [] });
    expect(formatDrift(clean)).toMatch(/^No drift/);
    expect(formatPlan(clean)).toBe("nothing to do; 1 in sync; the dashboard owns 0 other monitors and 0 other pages");
  });

  it("leaves the request bodies out of the JSON", () => {
    const json = planJson(buildPlan(decl(web), empty));
    expect(json.items[0]).not.toHaveProperty("body");
  });
});

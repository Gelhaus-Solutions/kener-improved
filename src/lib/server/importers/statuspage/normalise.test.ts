import { describe, expect, it } from "vitest";
import { ImportInputError, normaliseStatuspage } from "./normalise.js";
import fixture from "./fixtures/export.json";

describe("normaliseStatuspage", () => {
  it("reads components, groups, incidents and maintenance from one document", () => {
    const { data, notes } = normaliseStatuspage(fixture);
    expect(notes).toEqual([]);
    expect(data.components.filter((c) => !c.group)).toHaveLength(5);
    expect(data.components.filter((c) => c.group).map((g) => g.id)).toEqual(["g1", "g2"]);
    expect(data.incidents.map((i) => i.id)).toEqual(["i1", "i2", "i3", "i4", "i5", "m1", "m2"]);
    expect(data.subscribersIncluded).toBe(true);
    expect(data.subscribers).toHaveLength(3);
    expect(data.page?.subdomain).toBe("acmestatus");
  });

  it("takes the API's own list names, and merges maintenance listed apart", () => {
    const { data } = normaliseStatuspage({
      components: [{ id: "c1", name: "API" }],
      "component-groups": [{ id: "g1", name: "Core", components: ["c1"] }],
      incidents: [{ id: "i1", name: "x" }],
      scheduled_maintenances: [{ id: "m1", name: "y", scheduled_for: "2026-01-01T00:00:00Z" }],
    });
    expect(data.components.find((c) => c.id === "g1")?.group).toBe(true);
    expect(data.incidents.map((i) => i.id)).toEqual(["i1", "m1"]);
    expect(data.subscribersIncluded).toBe(false);
  });

  it("drops a row it cannot track and says so, rather than importing it half", () => {
    const { data, notes } = normaliseStatuspage({
      components: [{ id: "c1", name: "API" }, { name: "No id" }, { id: "c3", name: "  " }],
      incidents: [{ id: "i1" }, { id: "i2", name: "ok" }, "garbage"],
    });
    expect(data.components.map((c) => c.id)).toEqual(["c1"]);
    expect(data.incidents.map((i) => i.id)).toEqual(["i2"]);
    expect(notes.map((n) => n.kind).sort()).toEqual(["component", "component", "incident", "incident"]);
  });

  it("counts a numeric id as its string, so a re-run keys the same row", () => {
    const { data } = normaliseStatuspage({ components: [{ id: 42, name: "API" }] });
    expect(data.components[0].id).toBe("42");
  });

  it("refuses what is not an export", () => {
    expect(() => normaliseStatuspage([])).toThrow(ImportInputError);
    expect(() => normaliseStatuspage("x")).toThrow(ImportInputError);
    expect(() => normaliseStatuspage({})).toThrow(/Nothing to import/);
    expect(() => normaliseStatuspage({ components: "no" })).toThrow(/must be a list/);
  });
});

import { describe, expect, it } from "vitest";
import { DeclarationError, parseDeclaration } from "./declaration.js";

const problems = (text: string): string[] => {
  try {
    parseDeclaration(text);
  } catch (error) {
    if (error instanceof DeclarationError) return error.problems;
    throw error;
  }
  return [];
};

const valid = `
monitors:
  - tag: web
    name: Web
    monitor_type: API
    type_data: { url: "https://example.com" }
  - tag: db
    name: DB
groups:
  - tag: core
    name: Core
    type_data:
      monitors: [{ tag: web, weight: 0.5 }, { tag: db, weight: 0.5 }]
pages:
  - page_path: "~home"
    page_title: Status
    page_header: Status
    monitors: [core, web]
`;

describe("parseDeclaration", () => {
  it("reads monitors, groups and pages, and makes a group a GROUP monitor", () => {
    const d = parseDeclaration(valid);
    expect(d.monitors.map((m) => m.tag)).toEqual(["web", "db"]);
    expect(d.groups[0]).toMatchObject({ tag: "core", monitor_type: "GROUP" });
    expect(d.pages[0].page_path).toBe("~home");
  });

  it("reads JSON, which is YAML", () => {
    const d = parseDeclaration(JSON.stringify({ monitors: [{ tag: "a", name: "A" }] }));
    expect(d.monitors).toHaveLength(1);
  });

  it("accepts an empty file section", () => {
    expect(parseDeclaration("monitors:\n")).toEqual({ monitors: [], groups: [], pages: [] });
  });

  it("names the field of an unknown key, so a typo is not silently ignored", () => {
    expect(problems("monitors:\n  - tag: a\n    name: A\n    typedata: {}\n")).toEqual([
      "monitors[0]: unknown field 'typedata'",
    ]);
    expect(problems("monitor: []\n")).toEqual(["file: unknown field 'monitor'"]);
  });

  it("rejects a tag the API would refuse, and a tag used twice across monitors and groups", () => {
    expect(problems("monitors:\n  - tag: Web\n    name: W\n")[0]).toMatch(/tag must be lowercase/);
    const twice = problems(
      "monitors:\n  - tag: a\n    name: A\ngroups:\n  - tag: a\n    name: G\n    type_data: { monitors: [{ tag: b, weight: 1 }] }\n",
    );
    expect(twice).toContain("groups[0]: tag 'a' is declared twice");
  });

  it("needs a name, and a mapping for type_data", () => {
    expect(problems("monitors:\n  - tag: a\n    type_data: 3\n")).toEqual([
      "monitors 'a': name is required",
      "monitors 'a': type_data must be a mapping",
    ]);
  });

  it("keeps GROUP out of monitors and demands members in a group", () => {
    expect(problems("monitors:\n  - tag: a\n    name: A\n    monitor_type: GROUP\n")).toEqual([
      "monitors 'a': a GROUP monitor goes under groups",
    ]);
    expect(problems("groups:\n  - tag: g\n    name: G\n")).toEqual([
      "groups 'g': type_data.monitors must list the members",
    ]);
    expect(problems("groups:\n  - tag: g\n    name: G\n    type_data: { monitors: [{ tag: a }] }\n")).toEqual([
      "groups 'g': each member needs a tag and a numeric weight",
    ]);
    expect(
      problems("groups:\n  - tag: g\n    name: G\n    type_data: { monitors: [{ tag: g, weight: 1 }] }\n"),
    ).toEqual(["group 'g': cannot contain itself"]);
  });

  it("checks page paths, required titles and duplicate monitors", () => {
    expect(problems("pages:\n  - page_path: Bad Path\n    page_title: T\n    page_header: H\n")[0]).toMatch(
      /page_path must be/,
    );
    expect(problems("pages:\n  - page_path: a\n    page_title: T\n")).toEqual(["page 'a': page_header is required"]);
    expect(problems("pages:\n  - page_path: a\n    page_title: T\n    page_header: H\n    monitors: [x, x]\n")).toEqual(
      ["page 'a': monitors lists a tag twice"],
    );
  });

  it("rejects a file that is not a mapping, malformed YAML and an unknown version", () => {
    expect(problems("- a\n")).toEqual(["the file must be a mapping with monitors, groups and pages"]);
    expect(problems("monitors: [")[0]).toMatch(/not valid YAML or JSON/);
    expect(problems("version: 2\n")).toEqual(["version: only 1 is known"]);
  });
});

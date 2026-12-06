import { describe, it, expect } from "vitest";
import { FLEET_VERSION, LOCATION_HINTS, MAX_CHECKS_PER_REQUEST, isLocationHint, parseFleetRequest } from "./wire.js";

const check = {
  id: "c1",
  monitor_tag: "site",
  monitor_type: "API",
  type_data: { url: "https://example.com" },
  ts: 1_800_000_000,
  timeout_ms: 15_000,
};

describe("location hints", () => {
  it("knows the nine Durable Object areas and nothing else", () => {
    expect([...LOCATION_HINTS].sort()).toEqual(
      ["afr", "apac", "enam", "eeur", "me", "oc", "sam", "weur", "wnam"].sort(),
    );
    expect(isLocationHint("weur")).toBe(true);
    expect(isLocationHint("mars")).toBe(false);
    expect(isLocationHint(undefined)).toBe(false);
  });
});

describe("parseFleetRequest", () => {
  it("accepts a well formed request", () => {
    const parsed = parseFleetRequest({ v: FLEET_VERSION, id: "r1", regions: [{ hint: "weur", checks: [check] }] });
    expect(parsed.ok).toBe(true);
  });

  it("accepts a region with no checks", () => {
    expect(parseFleetRequest({ v: FLEET_VERSION, id: "r1", regions: [{ hint: "apac", checks: [] }] }).ok).toBe(true);
  });

  it.each([
    ["a non-object", "x"],
    ["an array", []],
    ["another version", { v: 2, id: "r", regions: [] }],
    ["no id", { v: FLEET_VERSION, regions: [] }],
    ["an empty id", { v: FLEET_VERSION, id: "", regions: [] }],
    ["regions that are not an array", { v: FLEET_VERSION, id: "r", regions: {} }],
    ["an unknown hint", { v: FLEET_VERSION, id: "r", regions: [{ hint: "mars", checks: [] }] }],
    ["checks that are not an array", { v: FLEET_VERSION, id: "r", regions: [{ hint: "weur", checks: {} }] }],
    [
      "a check without an id",
      { v: FLEET_VERSION, id: "r", regions: [{ hint: "weur", checks: [{ ...check, id: "" }] }] },
    ],
    [
      "a check with a zero timeout",
      { v: FLEET_VERSION, id: "r", regions: [{ hint: "weur", checks: [{ ...check, timeout_ms: 0 }] }] },
    ],
    [
      "a check with a non-numeric ts",
      { v: FLEET_VERSION, id: "r", regions: [{ hint: "weur", checks: [{ ...check, ts: "now" }] }] },
    ],
  ])("refuses %s", (_name, body) => {
    expect(parseFleetRequest(body).ok).toBe(false);
  });

  it("refuses more checks than one request may carry, counted across regions", () => {
    const half = Array.from({ length: MAX_CHECKS_PER_REQUEST / 2 + 1 }, (_, i) => ({ ...check, id: `c${i}` }));
    const parsed = parseFleetRequest({
      v: FLEET_VERSION,
      id: "r",
      regions: [
        { hint: "weur", checks: half },
        { hint: "apac", checks: half },
      ],
    });
    expect(parsed).toEqual({ ok: false, reason: "too many checks in one request" });
  });
});

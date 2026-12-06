import { describe, it, expect } from "vitest";
import { planFold, type FoldInput, type FoldMonitor } from "./fold.js";

const api = (
  tag: string,
  url: string,
  over: Partial<FoldMonitor> = {},
  typeData: Record<string, unknown> = {},
): FoldMonitor => ({
  tag,
  name: tag,
  status: "ACTIVE",
  monitor_type: "API",
  cron: "* * * * *",
  is_hidden: "NO",
  type_data: { url, method: "GET", timeout: 10000, headers: [], ...typeData },
  confirmation_threshold: 1,
  include_degraded_in_downtime: "NO",
  day_degraded_minimum_count: 1,
  day_down_minimum_count: 1,
  ...over,
});

const GROUP: FoldMonitor = {
  ...api("shop", ""),
  monitor_type: "GROUP",
  type_data: {},
};

const REGIONS = [
  { id: 1, code: "eu-central", name: "Frankfurt", usable_as_target: 1 },
  { id: 2, code: "us-east", name: "Virginia", usable_as_target: 1 },
  { id: 3, code: "probe-only", name: "Probe only", usable_as_target: 0 },
];

function input(over: Partial<FoldInput> = {}): FoldInput {
  const eu = api("shop-eu", "https://eu.example");
  const us = api("shop-us", "https://us.example");
  return {
    parent: GROUP,
    groupMembers: [
      { tag: "shop-eu", weight: 0.5 },
      { tag: "shop-us", weight: 0.5 },
    ],
    members: new Map([
      ["shop-eu", eu],
      ["shop-us", us],
    ]),
    mapping: [
      { tag: "shop-eu", region_id: 1 },
      { tag: "shop-us", region_id: 2 },
    ],
    regions: REGIONS,
    existingEndpointTags: new Set(),
    ...over,
  };
}

const codes = (findings: Array<{ code: string }>) => findings.map((finding) => finding.code);

describe("a group whose members differ only in URL", () => {
  it("folds, keeping each member's own address and the shared settings once", () => {
    const plan = planFold(input());
    expect(plan.blockers).toEqual([]);
    expect(plan.endpoints).toEqual([
      { tag: "shop-eu", region_id: 1, region_code: "eu-central", address: "https://eu.example" },
      { tag: "shop-us", region_id: 2, region_code: "us-east", address: "https://us.example" },
    ]);
    expect(plan.shared?.type_data).toEqual({ method: "GET", timeout: 10000, headers: [], endpointType: "API" });
    expect(plan.shared?.type_data).not.toHaveProperty("url");
  });

  it("does not treat a different key order as a difference", () => {
    const us = api("shop-us", "https://us.example");
    us.type_data = { headers: [], timeout: 10000, method: "GET", url: "https://us.example" };
    const base = input();
    base.members.set("shop-us", us);
    expect(planFold(base).blockers).toEqual([]);
  });
});

describe("what refuses the fold", () => {
  it("refuses members whose settings differ beyond the URL, naming the field", () => {
    const base = input();
    base.members.set("shop-us", api("shop-us", "https://us.example", {}, { method: "POST" }));
    const plan = planFold(base);
    expect(codes(plan.blockers)).toContain("settings_differ");
    expect(plan.differences.map((d) => d.field)).toEqual(["type_data.method"]);
    expect(plan.shared).toBeNull();
  });

  it("refuses members on different schedules", () => {
    const base = input();
    base.members.set("shop-us", api("shop-us", "https://us.example", { cron: "*/5 * * * *" }));
    expect(planFold(base).differences.map((d) => d.field)).toEqual(["cron"]);
  });

  it("refuses members with different thresholds", () => {
    const base = input();
    base.members.set("shop-us", api("shop-us", "https://us.example", { confirmation_threshold: 3 }));
    expect(planFold(base).differences.map((d) => d.field)).toEqual(["confirmation_threshold"]);
  });

  it("refuses something that is not a group", () => {
    expect(codes(planFold(input({ parent: { ...GROUP, monitor_type: "API" } })).blockers)).toEqual(["not_group"]);
  });

  it("refuses a member that is not an API monitor", () => {
    const base = input();
    base.members.set("shop-us", { ...api("shop-us", "x"), monitor_type: "PING" });
    expect(codes(planFold(base).blockers)).toContain("member_not_api");
  });

  it("refuses a member already in another service", () => {
    expect(codes(planFold(input({ existingEndpointTags: new Set(["shop-eu"]) })).blockers)).toContain(
      "member_is_endpoint",
    );
  });

  it("refuses a member that does not exist", () => {
    const base = input();
    base.members.delete("shop-us");
    expect(codes(planFold(base).blockers)).toContain("member_missing");
  });

  it("refuses a member with no region, and a region for a tag that is not a member", () => {
    const plan = planFold(
      input({
        mapping: [
          { tag: "shop-eu", region_id: 1 },
          { tag: "stranger", region_id: 2 },
        ],
      }),
    );
    expect(codes(plan.blockers)).toEqual(expect.arrayContaining(["member_unmapped", "mapping_unknown_tag"]));
  });

  it("refuses a probe-only region, an unknown region and one region used twice", () => {
    expect(
      codes(
        planFold(
          input({
            mapping: [
              { tag: "shop-eu", region_id: 3 },
              { tag: "shop-us", region_id: 99 },
            ],
          }),
        ).blockers,
      ),
    ).toEqual(expect.arrayContaining(["region_not_deployable", "region_unknown"]));

    expect(
      codes(
        planFold(
          input({
            mapping: [
              { tag: "shop-eu", region_id: 1 },
              { tag: "shop-us", region_id: 1 },
            ],
          }),
        ).blockers,
      ),
    ).toContain("region_duplicate");
  });

  it("refuses an empty group", () => {
    expect(codes(planFold(input({ groupMembers: [] })).blockers)).toEqual(["empty_group"]);
  });

  it("refuses a member with no URL", () => {
    const base = input();
    base.members.set("shop-us", api("shop-us", "  "));
    expect(codes(planFold(base).blockers)).toContain("member_no_address");
  });
});

describe("what it says out loud", () => {
  it("warns that unequal weights do not survive", () => {
    const plan = planFold(
      input({
        groupMembers: [
          { tag: "shop-eu", weight: 0.8 },
          { tag: "shop-us", weight: 0.2 },
        ],
      }),
    );
    expect(plan.blockers).toEqual([]);
    expect(codes(plan.warnings)).toContain("weights_lost");
  });

  it("is quiet about equal weights, including ones that differ by rounding", () => {
    const plan = planFold(
      input({
        groupMembers: [
          { tag: "shop-eu", weight: 0.333 },
          { tag: "shop-us", weight: 0.334 },
        ],
      }),
    );
    expect(codes(plan.warnings)).not.toContain("weights_lost");
  });

  it("warns about an inactive member without refusing", () => {
    const base = input();
    base.members.set("shop-us", api("shop-us", "https://us.example", { status: "INACTIVE" }));
    const plan = planFold(base);
    expect(plan.blockers).toEqual([]);
    expect(codes(plan.warnings)).toContain("member_inactive");
  });
});

import { describe, it, expect, beforeEach, vi } from "vitest";

const fake = {
  getMergeRegions: vi.fn<() => Promise<unknown[]>>(),
  getAllRegionTargetChildTags: vi.fn<() => Promise<Set<string>>>(),
  getSurfacesForMonitors: vi.fn<(tags: string[], parent: string) => Promise<unknown[]>>(),
  purgeExpiredFolds: vi.fn<(now: number) => Promise<number>>(),
  GetMonitorsParsed: vi.fn<(filter: { tag?: string }) => Promise<unknown[]>>(),
  applyFold: vi.fn<(...args: unknown[]) => Promise<void>>(),
};

vi.mock("$lib/server/db/db.js", () => ({
  default: {
    getMergeRegions: () => fake.getMergeRegions(),
    getAllRegionTargetChildTags: () => fake.getAllRegionTargetChildTags(),
    getSurfacesForMonitors: (tags: string[], parent: string) => fake.getSurfacesForMonitors(tags, parent),
    purgeExpiredFolds: (now: number) => fake.purgeExpiredFolds(now),
  },
}));
vi.mock("$lib/server/controllers/monitorsController.js", () => ({
  GetMonitorsParsed: (filter: { tag?: string }) => fake.GetMonitorsParsed(filter),
}));
vi.mock("$lib/server/regions/foldApply.js", () => ({
  applyFold: (...args: unknown[]) => fake.applyFold(...args),
}));

const action = (await import("./foldGroupMonitor.js")).default;

const base = {
  status: "ACTIVE",
  cron: "* * * * *",
  is_hidden: "NO",
  confirmation_threshold: 1,
  include_degraded_in_downtime: "NO",
  day_degraded_minimum_count: 1,
  day_down_minimum_count: 1,
};
const MONITORS: Record<string, unknown> = {
  shop: {
    ...base,
    tag: "shop",
    name: "Shop",
    monitor_type: "GROUP",
    type_data: {
      monitors: [
        { tag: "shop-eu", weight: 0.5 },
        { tag: "shop-us", weight: 0.5 },
      ],
    },
  },
  "shop-eu": { ...base, tag: "shop-eu", name: "eu", monitor_type: "API", type_data: { url: "https://eu.example" } },
  "shop-us": { ...base, tag: "shop-us", name: "us", monitor_type: "API", type_data: { url: "https://us.example" } },
};
const MAPPING = [
  { tag: "shop-eu", region_id: 1 },
  { tag: "shop-us", region_id: 2 },
];

beforeEach(() => {
  for (const fn of Object.values(fake)) fn.mockReset();
  fake.getMergeRegions.mockResolvedValue([
    { id: 1, code: "eu-central", name: "Frankfurt", usable_as_target: 1 },
    { id: 2, code: "us-east", name: "Virginia", usable_as_target: 1 },
  ]);
  fake.getAllRegionTargetChildTags.mockResolvedValue(new Set());
  fake.getSurfacesForMonitors.mockResolvedValue([
    { kind: "page", tag: "shop-eu", ref: "1" },
    { kind: "page", tag: "shop-us", ref: "1" },
    { kind: "slo_target", tag: "shop-eu", ref: "99.9" },
  ]);
  fake.purgeExpiredFolds.mockResolvedValue(0);
  fake.applyFold.mockResolvedValue();
  fake.GetMonitorsParsed.mockImplementation(async (filter) =>
    MONITORS[filter.tag ?? ""] ? [structuredClone(MONITORS[filter.tag ?? ""])] : [],
  );
});

const run = (payload: Record<string, unknown>) =>
  action.handler(payload as never, {} as never) as Promise<Record<string, any>>;

describe("without confirm", () => {
  it("is a dry run: reports the plan and the surfaces, writes nothing", async () => {
    const report = await run({ monitor_tag: "shop", members: MAPPING });

    expect(report.dry_run).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.endpoints).toHaveLength(2);
    expect(report.surface_summary).toEqual({ page: 2, slo_target: 1 });
    expect(fake.applyFold).not.toHaveBeenCalled();
  });

  it("reports blockers instead of throwing, so the operator sees all of them", async () => {
    const report = await run({ monitor_tag: "shop", members: [{ tag: "shop-eu", region_id: 1 }] });

    expect(report.ok).toBe(false);
    expect(report.blockers.map((b: { code: string }) => b.code)).toEqual(["member_unmapped"]);
    expect(fake.applyFold).not.toHaveBeenCalled();
  });

  it("says out loud that unequal weights will not survive", async () => {
    (MONITORS.shop as any).type_data.monitors = [
      { tag: "shop-eu", weight: 0.8 },
      { tag: "shop-us", weight: 0.2 },
    ];
    const report = await run({ monitor_tag: "shop", members: MAPPING });
    (MONITORS.shop as any).type_data.monitors = [
      { tag: "shop-eu", weight: 0.5 },
      { tag: "shop-us", weight: 0.5 },
    ];

    expect(report.warnings.map((w: { code: string }) => w.code)).toContain("weights_lost");
  });
});

describe("with confirm", () => {
  it("folds", async () => {
    const report = await run({ monitor_tag: "shop", members: MAPPING, confirm: true });

    expect(report.folded).toBe(true);
    expect(fake.applyFold).toHaveBeenCalledTimes(1);
    expect(fake.applyFold.mock.calls[0][0]).toBe("shop");
  });

  it("refuses while there is a blocker, and writes nothing", async () => {
    await expect(
      run({ monitor_tag: "shop", members: [{ tag: "shop-eu", region_id: 1 }], confirm: true }),
    ).rejects.toThrow(/cannot run/);
    expect(fake.applyFold).not.toHaveBeenCalled();
  });

  it("refuses a second fold of a service that is already folded", async () => {
    fake.GetMonitorsParsed.mockResolvedValue([{ ...(MONITORS.shop as object), monitor_type: "MULTI_REGION" }]);
    await expect(run({ monitor_tag: "shop", members: MAPPING, confirm: true })).rejects.toThrow(/already/);
    expect(fake.applyFold).not.toHaveBeenCalled();
  });

  it("only a literal true confirms", async () => {
    const report = await run({ monitor_tag: "shop", members: MAPPING, confirm: "true" });
    expect(report.dry_run).toBe(true);
    expect(fake.applyFold).not.toHaveBeenCalled();
  });
});

it("needs a monitor and refuses one that does not exist", async () => {
  await expect(run({})).rejects.toThrow(/required/);
  await expect(run({ monitor_tag: "nope", members: [] })).rejects.toThrow(/does not exist/);
});

import { describe, it, expect, beforeEach, vi } from "vitest";

/** In-memory stand-ins for the two things the fold writes through. */
const store = new Map<string, Record<string, unknown>>();
let fold: { previous_parent: string; previous_members: string; expires_at: number } | undefined;
let targets: Array<{ child_tag: string; region_id: number }> = [];
const updates: Array<Record<string, unknown>> = [];

const fake = {
  failOn: undefined as string | undefined,
};

vi.mock("../db/db.js", () => ({
  default: {
    addFold: async (input: { previousParent: unknown; previousMembers: unknown; expiresAt: number }) => {
      fold = {
        previous_parent: JSON.stringify(input.previousParent),
        previous_members: JSON.stringify(input.previousMembers),
        expires_at: input.expiresAt,
      };
    },
    getFold: async () => fold,
    removeFold: async () => {
      fold = undefined;
      return 1;
    },
    addRegionTarget: async (input: { childTag: string; regionId: number }) => {
      targets.push({ child_tag: input.childTag, region_id: input.regionId });
      return 1;
    },
    getRegionTargets: async () => targets,
    removeRegionTargetsForParent: async () => {
      targets = [];
      return 1;
    },
  },
}));

vi.mock("../controllers/monitorsController.js", () => ({
  GetMonitorsParsed: async (filter: { tag: string }) => {
    const found = store.get(filter.tag);
    return found ? [structuredClone(found)] : [];
  },
  UpdateMonitor: async (input: Record<string, unknown>) => {
    if (fake.failOn === input.tag && input.monitor_type === "MULTI_REGION") throw new Error("boom");
    updates.push(input);
    const tag = String(input.tag);
    const next = { ...input, type_data: JSON.parse(String(input.type_data)) };
    store.set(tag, next);
    return 1;
  },
}));

const { planFold } = await import("./fold.js");
const { applyFold, revertFold } = await import("./foldApply.js");

const member = (tag: string, url: string, hidden = "NO") => ({
  id: tag === "shop-eu" ? 2 : 3,
  tag,
  name: tag,
  status: "ACTIVE",
  monitor_type: "API",
  cron: "* * * * *",
  is_hidden: hidden,
  type_data: { url, method: "GET" },
  confirmation_threshold: 1,
  include_degraded_in_downtime: "NO",
  day_degraded_minimum_count: 1,
  day_down_minimum_count: 1,
  monitor_settings_json: {},
});

const GROUP_MEMBERS = [
  { tag: "shop-eu", weight: 0.7 },
  { tag: "shop-us", weight: 0.3 },
];

const group = () => ({
  id: 1,
  tag: "shop",
  name: "Shop",
  status: "ACTIVE",
  monitor_type: "GROUP",
  cron: "* * * * *",
  is_hidden: "NO",
  type_data: { monitors: GROUP_MEMBERS.map((m) => ({ ...m })), executionDelay: 1, latencyCalculation: "AVG" },
  confirmation_threshold: 1,
  include_degraded_in_downtime: "NO",
  day_degraded_minimum_count: 1,
  day_down_minimum_count: 1,
  monitor_settings_json: {},
});

async function doFold() {
  const parent = group();
  const members = new Map([
    ["shop-eu", member("shop-eu", "https://eu.example") as never],
    ["shop-us", member("shop-us", "https://us.example", "YES") as never],
  ]);
  const plan = planFold({
    parent: parent as never,
    groupMembers: GROUP_MEMBERS,
    members,
    mapping: [
      { tag: "shop-eu", region_id: 1 },
      { tag: "shop-us", region_id: 2 },
    ],
    regions: [
      { id: 1, code: "eu-central", name: "Frankfurt", usable_as_target: 1 },
      { id: 2, code: "us-east", name: "Virginia", usable_as_target: 1 },
    ],
    existingEndpointTags: new Set(),
  });
  expect(plan.blockers).toEqual([]);
  await applyFold("shop", plan, parent as never, GROUP_MEMBERS, members, 1000);
}

beforeEach(() => {
  store.clear();
  fold = undefined;
  targets = [];
  updates.length = 0;
  fake.failOn = undefined;
  store.set("shop", group());
  store.set("shop-eu", member("shop-eu", "https://eu.example"));
  store.set("shop-us", member("shop-us", "https://us.example", "YES"));
});

describe("folding", () => {
  it("makes the group a service, hides the members and keeps their tags", async () => {
    await doFold();

    expect(store.get("shop")?.monitor_type).toBe("MULTI_REGION");
    expect((store.get("shop")?.type_data as Record<string, unknown>).endpointType).toBe("API");
    expect(store.get("shop-eu")?.is_hidden).toBe("YES");
    expect(store.get("shop-eu")?.tag).toBe("shop-eu");
    expect(targets).toEqual([
      { child_tag: "shop-eu", region_id: 1 },
      { child_tag: "shop-us", region_id: 2 },
    ]);
  });

  it("keeps the old group and each member's visibility for 30 days", async () => {
    await doFold();
    expect(fold?.expires_at).toBe(1000 + 30 * 24 * 60 * 60);
    expect(JSON.parse(fold!.previous_members)).toEqual([
      { tag: "shop-eu", weight: 0.7, region_id: 1, was_hidden: "NO" },
      { tag: "shop-us", weight: 0.3, region_id: 2, was_hidden: "YES" },
    ]);
    expect(JSON.parse(fold!.previous_parent).monitor_type).toBe("GROUP");
  });

  it("rolls back when the parent cannot be updated", async () => {
    fake.failOn = "shop";
    await expect(doFold()).rejects.toThrow("boom");

    expect(store.get("shop")?.monitor_type).toBe("GROUP");
    expect(store.get("shop-eu")?.is_hidden).toBe("NO");
    expect(targets).toEqual([]);
    expect(fold).toBeUndefined();
  });
});

describe("unfolding", () => {
  it("restores the group with its weights and each member's own visibility", async () => {
    await doFold();
    const result = await revertFold("shop");

    expect(store.get("shop")?.monitor_type).toBe("GROUP");
    expect((store.get("shop")?.type_data as { monitors: unknown }).monitors).toEqual(GROUP_MEMBERS);
    expect(store.get("shop-eu")?.is_hidden).toBe("NO");
    // Hidden before the fold, so hidden after the unfold.
    expect(store.get("shop-us")?.is_hidden).toBe("YES");
    expect(targets).toEqual([]);
    expect(fold).toBeUndefined();
    expect(result.restored_members).toEqual(["shop-eu", "shop-us"]);
  });

  it("deactivates an endpoint added after the fold without deleting it", async () => {
    await doFold();
    store.set("shop__ap", member("shop__ap", "https://ap.example", "YES"));
    targets.push({ child_tag: "shop__ap", region_id: 3 });

    const result = await revertFold("shop");

    expect(result.deactivated_endpoints).toEqual(["shop__ap"]);
    expect(store.get("shop__ap")?.status).toBe("INACTIVE");
    expect(targets).toEqual([]);
  });

  it("leaves out a member deleted since and rebalances the rest", async () => {
    await doFold();
    store.delete("shop-us");

    const result = await revertFold("shop");

    expect(result.dropped_members).toEqual(["shop-us"]);
    expect((store.get("shop")?.type_data as { monitors: unknown }).monitors).toEqual([{ tag: "shop-eu", weight: 1 }]);
    // One member is not a group worth running.
    expect(store.get("shop")?.status).toBe("INACTIVE");
  });
});

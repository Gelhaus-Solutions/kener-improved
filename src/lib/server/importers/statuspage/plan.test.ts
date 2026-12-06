import { describe, expect, it } from "vitest";
import { normaliseStatuspage } from "./normalise.js";
import { planStatuspageImport, refKey, slugify, type PlanOptions, type RefTarget } from "./plan.js";
import fixture from "./fixtures/export.json";

const { data } = normaliseStatuspage(fixture);

function options(overrides: Partial<PlanOptions> = {}): PlanOptions {
  return {
    tagPrefix: "",
    existingTags: new Set(),
    refs: new Map<string, RefTarget>(),
    page: { path: "acmestatus", title: "Acme Status", header: "Acme Status" },
    limits: { maxWindowSeconds: 90 * 86400, maxRows: 100_000 },
    ...overrides,
  };
}

const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);

describe("slugify", () => {
  it("makes a tag Kener accepts", () => {
    expect(slugify("Légacy Mail")).toBe("legacy-mail");
    expect(slugify("  API / v2 (EU)  ")).toBe("api-v2-eu");
    expect(slugify("日本")).toBe("component");
    expect(slugify("a".repeat(80))).toHaveLength(48);
  });
});

describe("components and groups", () => {
  const plan = planStatuspageImport(data, options());

  it("plans a group monitor with its members after it, in page order", () => {
    expect(plan.monitors.map((m) => `${m.kind}:${m.tag}`)).toEqual([
      "group:core",
      "component:api",
      "component:web-app",
      "component:billing-portal",
      "component:legacy-mail",
      "component:billing-portal-2",
    ]);
    expect(plan.monitors.find((m) => m.tag === "core")?.members).toEqual(["c1", "c2"]);
    expect(plan.monitors.every((m) => m.action === "create")).toBe(true);
  });

  it("keeps a clashing name apart instead of overwriting", () => {
    const next = planStatuspageImport(data, options({ existingTags: new Set(["api", "billing-portal"]) }));
    expect(next.monitors.map((m) => m.tag)).toContain("api-2");
    expect(next.monitors.map((m) => m.tag)).toContain("billing-portal-2");
    expect(next.monitors.map((m) => m.tag)).toContain("billing-portal-3");
  });

  it("builds the tag from the org's prefix and keeps the slug bare", () => {
    const next = planStatuspageImport(data, options({ tagPrefix: "acme" }));
    const api = next.monitors.find((m) => m.external_id === "c1")!;
    expect(api.tag).toBe("acme_api");
    expect(api.slug).toBe("api");
  });

  it("does not make a one-member group, and says so", () => {
    expect(plan.monitors.find((m) => m.external_id === "g2")).toBeUndefined();
    expect(plan.skipped).toContainEqual(
      expect.objectContaining({ kind: "group", subject: "Mail", reason: expect.stringContaining("at least two") }),
    );
  });

  it("reports what a component carried that Kener drops", () => {
    const reasons = plan.lossy.filter((n) => n.kind === "component").map((n) => `${n.subject}: ${n.reason}`);
    expect(reasons.some((r) => r.startsWith("Billing Portal: was degraded_performance"))).toBe(true);
    expect(reasons.some((r) => r.includes("only_show_if_degraded"))).toBe(true);
    expect(reasons.some((r) => r.includes("showcase off"))).toBe(true);
  });

  it("marks what an earlier run wrote as existing and keeps its tag", () => {
    const refs = new Map<string, RefTarget>([[refKey("component", "c1"), { local_id: null, local_key: "my-api" }]]);
    const next = planStatuspageImport(data, options({ refs }));
    const api = next.monitors.find((m) => m.external_id === "c1")!;
    expect(api).toMatchObject({ action: "exists", tag: "my-api" });
  });
});

describe("incidents", () => {
  const plan = planStatuspageImport(data, options());
  const i1 = plan.incidents.find((i) => i.external_id === "i1")!;

  it("takes the worst state each component reached, not its last", () => {
    expect(i1.components).toEqual([{ external_id: "c1", component_impact: "PARTIAL_OUTAGE" }]);
    expect(i1.severity).toBe("MAJOR");
  });

  it("uses the incident's own start and resolution", () => {
    expect(i1.start).toBe(T("2026-03-02T10:05:00Z"));
    expect(i1.end).toBe(T("2026-03-02T12:00:00Z"));
  });

  it("orders the timeline oldest first, drops empty text and clamps what falls outside", () => {
    expect(i1.comments.map((c) => [c.state, c.comment])).toEqual([
      ["INVESTIGATING", "Looking into it."],
      ["IDENTIFIED", "Found the cause."],
      ["RESOLVED", "Fixed."],
    ]);
    expect(i1.comments[0].commented_at).toBe(i1.start);
    const lossy = plan.lossy.filter((n) => n.subject.includes("(i1)")).map((n) => n.reason);
    expect(lossy).toContainEqual(expect.stringContaining("1 update(s) were dated outside"));
    expect(lossy).toContainEqual(expect.stringContaining("1 update(s) had no text"));
    expect(lossy).toContainEqual(expect.stringContaining("postmortem"));
  });

  it("derives a component impact from the incident when no update changed one, and says so", () => {
    const i2 = plan.incidents.find((i) => i.external_id === "i2")!;
    expect(i2.components).toEqual([{ external_id: "c3", component_impact: "DEGRADED_PERFORMANCE" }]);
    expect(plan.lossy).toContainEqual(
      expect.objectContaining({
        subject: "Slow invoices (i2)",
        reason: expect.stringContaining("derived from the incident"),
      }),
    );
  });

  it("refuses an open incident, one over the window, and one with nothing to attach to", () => {
    expect(plan.incidents.map((i) => i.external_id)).toEqual(["i1", "i2"]);
    const reasons = Object.fromEntries(
      plan.skipped.filter((n) => n.kind === "incident").map((n) => [n.subject, n.reason]),
    );
    expect(reasons["Database failover (i3)"]).toContain("not resolved");
    expect(reasons["Long degradation (i4)"]).toContain("90-day limit");
    expect(reasons["Old SMS outage (i5)"]).toContain("not in the export");
  });

  it("keeps the incident but leaves the bars alone when the overlay would pass the row cap", () => {
    const next = planStatuspageImport(data, options({ limits: { maxWindowSeconds: 90 * 86400, maxRows: 10 } }));
    const big = next.incidents.find((i) => i.external_id === "i1")!;
    expect(big.write_timeline).toBe(false);
    expect(big.overlay_rows).toBe(0);
    expect(next.lossy).toContainEqual(
      expect.objectContaining({ reason: expect.stringContaining("without marking the bars") }),
    );
    expect(plan.incidents.find((i) => i.external_id === "i1")!.write_timeline).toBe(true);
  });

  it("counts overlay rows per minute per component that marks a bar", () => {
    expect(i1.overlay_rows).toBe(((T("2026-03-02T12:00:00Z") - T("2026-03-02T10:05:00Z")) / 60 + 1) * 1);
  });
});

describe("maintenance", () => {
  const plan = planStatuspageImport(data, options());

  it("imports finished maintenance with its window, components and posts", () => {
    expect(plan.maintenances).toHaveLength(1);
    const m = plan.maintenances[0];
    expect(m).toMatchObject({ external_id: "m1", title: "Database upgrade", components: ["c1", "c2"] });
    expect(m.end - m.start).toBe(2 * 3600);
    expect(m.updates.map((u) => u.status)).toEqual(["SCHEDULED", "ONGOING", "COMPLETED"]);
  });

  it("refuses maintenance that has not finished, because creating one mails subscribers", () => {
    expect(plan.skipped).toContainEqual(
      expect.objectContaining({
        kind: "maintenance",
        subject: "Network window (m2)",
        reason: expect.stringContaining("not completed"),
      }),
    );
  });
});

describe("running it again", () => {
  it("shows every written row as existing and plans nothing new", () => {
    const first = planStatuspageImport(data, options());
    const refs = new Map<string, RefTarget>();
    for (const m of first.monitors) refs.set(refKey(m.kind, m.external_id), { local_id: null, local_key: m.tag });
    for (const i of first.incidents) refs.set(refKey("incident", i.external_id), { local_id: 1, local_key: null });
    for (const m of first.maintenances)
      refs.set(refKey("maintenance", m.external_id), { local_id: 1, local_key: null });

    const second = planStatuspageImport(
      data,
      options({ refs, existingTags: new Set(first.monitors.map((m) => m.tag)) }),
    );
    expect(second.monitors.every((m) => m.action === "exists")).toBe(true);
    expect(second.incidents.every((i) => i.action === "exists")).toBe(true);
    expect(second.maintenances.every((m) => m.action === "exists")).toBe(true);
    expect(second.monitors.map((m) => m.tag)).toEqual(first.monitors.map((m) => m.tag));
  });
});

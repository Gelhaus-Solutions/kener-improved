import { describe, expect, it } from "vitest";
import { EvidenceRequestError, evidenceFilename, parseEvidenceRequest, parseInstant } from "./request.js";

const params = (o: Record<string, string>) => ({ get: (name: string) => o[name] ?? null });

describe("parseInstant", () => {
  it("reads a date as midnight UTC and a number as seconds", () => {
    expect(parseInstant("2026-01-01", "from")).toBe(1767225600);
    expect(parseInstant("1767225600", "from")).toBe(1767225600);
  });

  it("refuses anything else", () => {
    expect(() => parseInstant("yesterday", "from")).toThrow(EvidenceRequestError);
    expect(() => parseInstant("2026-13-45", "from")).toThrow(EvidenceRequestError);
  });
});

describe("parseEvidenceRequest", () => {
  it("requires a period rather than inventing one", () => {
    expect(() => parseEvidenceRequest(params({}))).toThrow(/from and to are required/);
    expect(() => parseEvidenceRequest(params({ from: "2026-01-01" }))).toThrow(/required/);
  });

  it("defaults to every component, daily buckets, maintenance excluded", () => {
    const r = parseEvidenceRequest(params({ from: "2026-01-01", to: "2026-04-01" }));
    expect(r).toMatchObject({
      scopeType: "ALL",
      scopeRef: "",
      grain: "1d",
      excludeMaintenance: true,
      degradedCountsAsBad: false,
    });
  });

  it("rejects an inverted or over-long period and a scope without a reference", () => {
    expect(() => parseEvidenceRequest(params({ from: "2026-02-01", to: "2026-01-01" }))).toThrow(/after from/);
    expect(() => parseEvidenceRequest(params({ from: "2024-01-01", to: "2026-01-01" }))).toThrow(/400 days/);
    expect(() => parseEvidenceRequest(params({ from: "2026-01-01", to: "2026-02-01", scope_type: "PAGE" }))).toThrow(
      /scope_ref/,
    );
    expect(() => parseEvidenceRequest(params({ from: "2026-01-01", to: "2026-02-01", scope_type: "NOPE" }))).toThrow(
      /scope_type/,
    );
    expect(() => parseEvidenceRequest(params({ from: "2026-01-01", to: "2026-02-01", grain: "1w" }))).toThrow(/grain/);
  });

  it("reads the switches", () => {
    const r = parseEvidenceRequest(
      params({ from: "2026-01-01", to: "2026-02-01", exclude_maintenance: "0", degraded_counts_as_bad: "1" }),
    );
    expect(r.excludeMaintenance).toBe(false);
    expect(r.degradedCountsAsBad).toBe(true);
  });
});

describe("evidenceFilename", () => {
  it("names scope and period and strips anything unsafe", () => {
    const r = parseEvidenceRequest(
      params({ from: "2026-01-01", to: "2026-04-01", scope_type: "PAGE", scope_ref: "../etc/passwd" }),
    );
    expect(evidenceFilename(r)).toBe("evidence-PAGE-_etc_passwd-20260101-20260401.tar.gz");
  });
});

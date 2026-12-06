import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, createHash, type KeyObject } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import type { AuditLogRecord } from "../types/db.js";

vi.mock("../db/db.js", () => ({ default: {} }));

const { archiveStream, createEvidenceArchive, isMonitorChange } = await import("./bundle.js");
const { TarReader } = await import("./tar.js");
const { verifyArchive } = await import("./verify.js");
type EvidenceData = import("./types.js").EvidenceData;

const FROM = 1_767_225_600; // 2026-01-01
const TO = FROM + 30 * 86400;

function auditRow(id: number, ts: number, action: string, extra: Partial<AuditLogRecord> = {}): AuditLogRecord {
  return {
    id,
    org_id: 1,
    ts,
    actor_type: "user",
    actor_id: "7",
    actor_label: "Ops, Night",
    action,
    outcome: "ok",
    before_json: null,
    after_json: null,
    ...extra,
  };
}

function data(overrides: Partial<EvidenceData> = {}): EvidenceData {
  const verdict = { good: 990, bad: 10, total: 1000, excluded: 30 };
  return {
    generatedAt: TO + 3600,
    generator: "9.9.9",
    org: { id: 1, name: "Acme" },
    scope: { type: "ALL", ref: "", label: "All components" },
    range: { from: FROM, to: TO, requestedTo: TO, grain: "1d", clamped: false },
    terms: { excludeMaintenance: true, degradedCountsAsBad: false },
    model: {
      generatedAt: TO,
      scope: { type: "ALL", ref: "", label: "All components" },
      range: { from: FROM, to: TO, requestedTo: TO, grain: "1d", clamped: false },
      terms: { excludeMaintenance: true, degradedCountsAsBad: false },
      monitorTags: null,
      components: [
        {
          monitor_tag: "api",
          monitor_name: "API, public",
          verdict,
          uptimePercent: 99,
          latencyAvgMs: 120.5,
          latencyMinMs: 10,
          latencyMaxMs: 900,
        },
      ],
      overall: { verdict, uptimePercent: 99 },
    },
    slos: [
      {
        name: "API 99.5",
        objectivePercent: 99.5,
        uptimePercent: 99,
        budgetRemainingPercent: -100,
        windowLabel: "30 days",
      },
    ],
    monitors: [
      { tag: "api", name: "API, public", type: "API", category: null, cron: "* * * * *", hidden: false, status: "UP" },
    ],
    incidents: [
      {
        id: 7,
        title: 'Outage "EU"',
        severity: "MAJOR",
        startedAt: FROM + 3600,
        resolvedAt: FROM + 7200,
        durationSeconds: 3600,
        monitorTags: ["api"],
        monitorNames: ["API, public"],
        basis: "REPORTED",
        source: "BACKFILL",
        state: "RESOLVED",
        detectedAt: null,
        acknowledgedAt: null,
        identifiedAt: null,
        mitigatedAt: null,
        suppressedNotifications: true,
        comments: [
          { at: FROM + 5000, comment: "Fixed", state: "RESOLVED", status: "ACTIVE" },
          { at: FROM + 4000, comment: "Looking", state: "INVESTIGATING", status: "ACTIVE" },
        ],
        postmortem: {
          id: 1,
          org_id: 1,
          incident_id: 7,
          status: "PUBLISHED",
          title: "Postmortem",
          summary: null,
          root_cause: "Bad deploy",
          impact_description: null,
          resolution: null,
          body_md: null,
          action_items: JSON.stringify([{ text: "Add canary", owner: null, due_at: null, status: "OPEN" }]),
          timeline_source: "COMMENTS",
          timeline_custom: null,
          published_at: FROM + 9000,
          author_user_id: 1,
          last_editor_user_id: 1,
          notify_subscribers: "NO",
          created_at: "x",
          updated_at: "x",
        },
      },
    ],
    incidentMetrics: {
      from: FROM,
      to: TO,
      bucket: "week",
      incidentCount: 1,
      measures: [],
      bySeverity: [],
      byComponent: [],
      trend: [],
      basis: { alert: 0, reported: 1 },
    },
    incidentsTruncated: false,
    maintenance: [
      {
        eventId: 3,
        maintenanceId: 2,
        title: "DB upgrade",
        description: null,
        status: "COMPLETED",
        startedAt: FROM + 86400,
        endedAt: FROM + 86400 + 1800,
        components: ["api"],
        suppressAlerts: "YES",
        updates: [{ at: FROM + 86500, eventStatus: "ONGOING", text: "Started" }],
      },
    ],
    auditEarliestTs: FROM - 100,
    auditRows: async function* () {
      yield auditRow(1, FROM + 10, "storeMonitorData", { before_json: '{"a":1}', after_json: '{"a":2}' });
      yield auditRow(2, FROM + 20, "createUser");
      yield auditRow(3, FROM + 30, "deleteMonitor", { outcome: "denied" });
    },
    uptimeBucketLines: async function* () {
      yield "monitor_tag,monitor_name,bucket_start\n";
      yield "api,API,1767225600\n";
    },
    hourlyBuckets: async function* () {
      // api has hours 0..23 of day one, then nothing for the rest of the period.
      for (let h = 0; h < 24; h++) yield { tag: "api", point: { start: FROM + h * 3600, total: 60, noData: 0 } };
    },
    hourlyStep: 3600,
    pdf: async () => Buffer.from("%PDF-fake"),
    ...overrides,
  };
}

async function toBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function untar(gz: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer[]>();
  let current = "";
  const reader = new TarReader({
    start(name) {
      current = name;
      out.set(name, []);
    },
    data(c) {
      out.get(current)!.push(Buffer.from(c));
    },
    end() {},
  });
  reader.push(gunzipSync(gz));
  expect(reader.complete).toBe(true);
  return new Map([...out].map(([n, parts]) => [n, Buffer.concat(parts)]));
}

function keys(): { priv: KeyObject; pub: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { priv: privateKey, pub: publicKey };
}

async function build(d: EvidenceData, privateKey: KeyObject | null = null, tmpDir?: string) {
  const archive = await createEvidenceArchive(d, { privateKey, tmpDir });
  const gz = await toBuffer(archiveStream(archive));
  return { archive, gz, files: untar(gz) };
}

describe("createEvidenceArchive", () => {
  it("contains the whole record of the period and a manifest", async () => {
    const { files } = await build(data());
    expect([...files.keys()].sort()).toEqual(
      [
        "audit-trail.csv",
        "cover.md",
        "evidence.json",
        "incident-metrics.json",
        "incident-timeline.csv",
        "incidents.csv",
        "maintenance-updates.csv",
        "maintenance.csv",
        "manifest.json",
        "monitor-changes.csv",
        "monitoring-gaps.csv",
        "monitors.csv",
        "postmortems.json",
        "slo-targets.json",
        "uptime-buckets.csv",
        "uptime-report.pdf",
        "uptime-summary.csv",
      ].sort(),
    );
  });

  it("lists every file in the manifest with the SHA-256 of what is in the archive", async () => {
    const { files } = await build(data());
    const manifest = JSON.parse(files.get("manifest.json")!.toString());
    expect(manifest.signature).toBe("none");
    expect(manifest.files.map((f: { path: string }) => f.path)).not.toContain("manifest.json");
    for (const f of manifest.files) {
      const content = files.get(f.path)!;
      expect(content.length).toBe(f.bytes);
      expect(createHash("sha256").update(content).digest("hex")).toBe(f.sha256);
    }
    expect(manifest.files.length).toBe(files.size - 1);
  });

  it("writes the audit trail unfiltered and the monitor changes as a view of it", async () => {
    const { files } = await build(data());
    const trail = files.get("audit-trail.csv")!.toString().trim().split("\n");
    expect(trail).toHaveLength(4);
    expect(trail[1]).toContain("storeMonitorData");
    expect(trail[2]).toContain("createUser");
    expect(trail[1]).toContain('"Ops, Night"');
    const changes = files.get("monitor-changes.csv")!.toString().trim().split("\n");
    expect(changes).toHaveLength(3);
    expect(changes.join("\n")).toContain("deleteMonitor");
    expect(changes.join("\n")).toContain("denied");
    expect(changes.join("\n")).not.toContain("createUser");
  });

  it("writes incidents with their provenance and a timeline oldest first", async () => {
    const { files } = await build(data());
    const incidents = files.get("incidents.csv")!.toString();
    expect(incidents).toContain('"Outage ""EU"""');
    expect(incidents).toContain("BACKFILL");
    expect(incidents).toContain("PUBLISHED");
    const timeline = files.get("incident-timeline.csv")!.toString();
    expect(timeline.indexOf("Looking")).toBeLessThan(timeline.indexOf("Fixed"));
    const postmortems = JSON.parse(files.get("postmortems.json")!.toString());
    expect(postmortems[0].root_cause).toBe("Bad deploy");
    expect(postmortems[0].action_items).toEqual([{ text: "Add canary", owner: null, due_at: null, status: "OPEN" }]);
  });

  it("says what it does not show, in the cover and in evidence.json", async () => {
    const { files, archive } = await build(data());
    const cover = files.get("cover.md")!.toString();
    expect(cover).toContain("What this evidence does not show");
    expect(cover).toContain("ids 7");
    expect(cover).toContain("no usable samples");
    expect(cover).not.toContain("—");
    const evidence = JSON.parse(files.get("evidence.json")!.toString());
    expect(evidence.limitations.map((l: { code: string }) => l.code)).toEqual(archive.limitations.map((l) => l.code));
    expect(evidence.counts).toMatchObject({ incidents: 1, postmortems: 1, audit_rows: 3, maintenance_occurrences: 1 });
  });

  it("lists the monitoring gap after the last hourly bucket", async () => {
    const { files } = await build(data());
    const gaps = files.get("monitoring-gaps.csv")!.toString();
    expect(gaps).toContain("after-last-sample");
    expect(gaps).not.toContain("before-first-sample");
  });

  it("calls a component with no hourly buckets dark for the whole period", async () => {
    const { files } = await build(data({ hourlyBuckets: async function* () {} }));
    const gaps = files.get("monitoring-gaps.csv")!.toString().trim().split("\n");
    expect(gaps).toHaveLength(2);
    expect(gaps[1]).toContain("no-samples");
    expect(gaps[1]).toContain("720.00");
  });

  it("leaves the PDF out, and says nothing else changes, when it cannot be rendered", async () => {
    const { files } = await build(data({ pdf: async () => null }));
    expect(files.has("uptime-report.pdf")).toBe(false);
    expect(files.has("uptime-summary.csv")).toBe(true);
  });

  it("is byte-identical when built twice from the same data", async () => {
    const a = await build(data());
    const b = await build(data());
    expect(a.gz.equals(b.gz)).toBe(true);
  });

  it("removes its spool directory once the archive has been read", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-test-"));
    try {
      await build(data(), null, tmp);
      await new Promise((r) => setTimeout(r, 20));
      expect(fs.readdirSync(tmp)).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("removes its spool directory when building fails", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-test-"));
    try {
      await expect(
        createEvidenceArchive(
          data({
            auditRows: async function* () {
              yield auditRow(1, FROM, "x");
              throw new Error("db went away");
            },
          }),
          { tmpDir: tmp },
        ),
      ).rejects.toThrow("db went away");
      expect(fs.readdirSync(tmp)).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("signing and verifying", () => {
  it("verifies a signed archive against the right key", async () => {
    const { priv, pub } = keys();
    const { gz, files } = await build(data(), priv);
    expect(files.has("manifest.sig")).toBe(true);
    const manifest = JSON.parse(files.get("manifest.json")!.toString());
    expect(manifest.signature).toBe("ed25519");
    expect(manifest.signing_key_id).toMatch(/^[0-9a-f]{16}$/);

    const result = await verifyArchive(Readable.from(gz), pub);
    expect(result).toMatchObject({ ok: true, signature: "valid", signingKeyId: manifest.signing_key_id });
  });

  it("rejects a signature checked against another key", async () => {
    const { priv } = keys();
    const other = keys();
    const { gz } = await build(data(), priv);
    const result = await verifyArchive(Readable.from(gz), other.pub);
    expect(result.ok).toBe(false);
    expect(result.signature).toBe("invalid");
  });

  it("checks the hashes without a key and says the signature was not checked", async () => {
    const { priv } = keys();
    const { gz } = await build(data(), priv);
    const result = await verifyArchive(Readable.from(gz), null);
    expect(result).toMatchObject({ ok: true, signature: "unchecked" });
  });

  it("reports an unsigned archive as hashes only", async () => {
    const { gz } = await build(data());
    expect(await verifyArchive(Readable.from(gz), null)).toMatchObject({ ok: true, signature: "absent" });
  });

  it("catches a file edited after the archive was made", async () => {
    const { priv, pub } = keys();
    const { gz } = await build(data(), priv);
    const tar = gunzipSync(gz);
    const at = tar.indexOf("Looking");
    expect(at).toBeGreaterThan(0);
    tar.write("Hiding!", at);
    const result = await verifyArchive(Readable.from(gzipSync(tar)), pub);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("incident-timeline.csv does not match its manifest entry");
  });

  it("catches an edited manifest even when the file hashes were adjusted to match", async () => {
    const { priv, pub } = keys();
    const { gz } = await build(data(), priv);
    const tar = gunzipSync(gz);
    // evidence.json carries the same line, so take the last one: manifest.json.
    const at = tar.lastIndexOf('"generator": "9.9.9"');
    tar.write('"generator": "1.1.1"', at);
    const result = await verifyArchive(Readable.from(gzipSync(tar)), pub);
    expect(result.ok).toBe(false);
    expect(result.signature).toBe("invalid");
  });

  it("catches a truncated archive", async () => {
    const { gz } = await build(data());
    const tar = gunzipSync(gz);
    const result = await verifyArchive(Readable.from(gzipSync(tar.subarray(0, tar.length - 2048))), null);
    expect(result.ok).toBe(false);
  });

  it("refuses a signing key that is not Ed25519", async () => {
    const { generateKeyPairSync: gen } = await import("node:crypto");
    const { loadPrivateKey } = await import("./sign.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-key-"));
    try {
      const { privateKey } = gen("ec", { namedCurve: "P-256" });
      fs.writeFileSync(path.join(dir, "k.pem"), privateKey.export({ type: "pkcs8", format: "pem" }));
      expect(() => loadPrivateKey(path.join(dir, "k.pem"))).toThrow(/Ed25519/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("isMonitorChange", () => {
  it("matches the monitor admin actions and nothing else", () => {
    for (const action of ["storeMonitorData", "deleteMonitor", "cloneMonitor", "setMonitorCategory"]) {
      expect(isMonitorChange(action)).toBe(true);
    }
    for (const action of ["createUser", "storeSiteData", "evidence.export"])
      expect(isMonitorChange(action)).toBe(false);
  });
});

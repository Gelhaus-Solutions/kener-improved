import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { Readable } from "node:stream";
import { createGzip } from "node:zlib";
import { csvEscape } from "../reports/csvUptimeReport.js";
import { tarStream, type TarEntry } from "./tar.js";
import { keyIdOf, signManifest, type ManifestSignature } from "./sign.js";
import { buildLimitations, findGaps, unionSeconds, type Gap, type Limitation } from "./limitations.js";
import type { EvidenceData } from "./types.js";

/**
 * Writing the evidence archive (J5).
 *
 * One archive, one scope statement. The auditor gets `cover.md` first, the
 * figures it states in `uptime-summary.csv` and `uptime-buckets.csv`, the
 * incident record behind them, and a list of what none of it shows. A
 * `manifest.json` lists every file with its SHA-256; with a signing key it is
 * signed, which is what turns "printed" into "tamper-evident".
 *
 * **Every file is spooled to disk before it is archived.** A tar header needs the
 * size up front, and the audit trail and the uptime buckets are unbounded, so a
 * file is written once (hashing as it goes) and read back once into the archive.
 * Nothing here holds a whole file in memory.
 */

export const EVIDENCE_SCHEMA = 1;

/** Cap on gap rows written per monitor; a monitor that flaps hourly for a year would otherwise dominate. */
const MAX_GAPS_PER_MONITOR = 500;

export interface ManifestFile {
  path: string;
  bytes: number;
  sha256: string;
  description: string;
}

export interface Manifest {
  schema: number;
  generated_at: number;
  generated_at_utc: string;
  generator: string | null;
  organisation: { id: number; name: string };
  period: { from: number; to: number; from_utc: string; to_utc: string };
  scope: { type: string; ref: string; label: string };
  /** "ed25519" when signed, "none" when the archive is only hashed. */
  signature: "ed25519" | "none";
  /** Names the signing key when signed. */
  signing_key_id: string | null;
  files: ManifestFile[];
}

export interface EvidenceArchive {
  entries: TarEntry[];
  manifest: Manifest;
  limitations: Limitation[];
  /** Removes the spool directory. Call after the archive has been consumed or abandoned. */
  cleanup: () => void;
}

function iso(ts: number): string {
  return new Date(ts * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function line(cells: Array<string | number | null | undefined>): string {
  return cells.map((cell) => csvEscape(cell)).join(",") + "\n";
}

function isoOrEmpty(ts: number | null | undefined): string {
  return ts === null || ts === undefined ? "" : iso(ts);
}

class SpoolWriter {
  private readonly hash = createHash("sha256");
  bytes = 0;
  private readonly stream: fs.WriteStream;

  constructor(readonly file: string) {
    this.stream = fs.createWriteStream(file);
    // An error on a stream nobody is waiting on would be an uncaught exception.
    // A write or close that is waiting sees it through `once`, which rejects.
    this.stream.on("error", () => {});
  }

  /** Abandons the file. Used when the build fails, before its directory is removed. */
  destroy(): void {
    this.stream.destroy();
  }

  async write(text: string | Buffer): Promise<void> {
    const buffer = typeof text === "string" ? Buffer.from(text, "utf8") : text;
    this.hash.update(buffer);
    this.bytes += buffer.length;
    if (!this.stream.write(buffer)) await once(this.stream, "drain");
  }

  async close(): Promise<string> {
    this.stream.end();
    await once(this.stream, "finish");
    return this.hash.digest("hex");
  }
}

class Spool {
  readonly files: Array<ManifestFile & { file: string }> = [];
  private n = 0;

  constructor(readonly dir: string) {}

  async add(name: string, description: string, fill: (w: SpoolWriter) => Promise<void>): Promise<void> {
    const writer = new SpoolWriter(path.join(this.dir, `${String(this.n++).padStart(3, "0")}.part`));
    let sha256: string;
    try {
      await fill(writer);
      sha256 = await writer.close();
    } catch (error) {
      writer.destroy();
      throw error;
    }
    this.files.push({ path: name, bytes: writer.bytes, sha256, description, file: writer.file });
  }
}

const AUDIT_COLUMNS = [
  "id",
  "ts",
  "ts_utc",
  "org_id",
  "request_id",
  "actor_type",
  "actor_id",
  "actor_label",
  "action",
  "permission",
  "target_type",
  "target_id",
  "outcome",
  "status_code",
  "ip",
  "user_agent",
  "before_json",
  "after_json",
  "meta_json",
] as const;

const MONITOR_CHANGE_COLUMNS = [
  "ts_utc",
  "actor_type",
  "actor_label",
  "action",
  "target_id",
  "outcome",
  "before_json",
  "after_json",
] as const;

/** Admin actions that touch a monitor. Reads are never audited, so the name test is enough. */
export function isMonitorChange(action: string): boolean {
  return /monitor/i.test(action);
}

function parseJson(text: string | null | undefined): unknown {
  if (text === null || text === undefined || text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function hoursLabel(seconds: number): string {
  return (seconds / 3600).toFixed(2);
}

export interface BuildOptions {
  /** Directory the spool goes under. Defaults to the OS temp directory. */
  tmpDir?: string;
  privateKey?: KeyObject | null;
}

export async function createEvidenceArchive(data: EvidenceData, options: BuildOptions = {}): Promise<EvidenceArchive> {
  const dir = fs.mkdtempSync(path.join(options.tmpDir ?? os.tmpdir(), "kener-evidence-"));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });

  try {
    const spool = new Spool(dir);
    const { range, model } = data;

    // ---------------------------------------------------------------- uptime
    await spool.add("uptime-summary.csv", "Attainment per component over the period", async (w) => {
      await w.write(
        line([
          "monitor_tag",
          "monitor_name",
          "uptime_percent",
          "good_samples",
          "bad_samples",
          "excluded_samples",
          "latency_avg_ms",
          "latency_min_ms",
          "latency_max_ms",
        ]),
      );
      for (const c of model.components) {
        await w.write(
          line([
            c.monitor_tag,
            c.monitor_name,
            c.uptimePercent === null ? "" : c.uptimePercent.toFixed(4),
            c.verdict.good,
            c.verdict.bad,
            c.verdict.excluded,
            c.latencyAvgMs === null ? "" : c.latencyAvgMs.toFixed(2),
            c.latencyMinMs === null ? "" : c.latencyMinMs.toFixed(2),
            c.latencyMaxMs === null ? "" : c.latencyMaxMs.toFixed(2),
          ]),
        );
      }
      await w.write(
        line([
          "(all)",
          "All components in scope",
          model.overall.uptimePercent === null ? "" : model.overall.uptimePercent.toFixed(4),
          model.overall.verdict.good,
          model.overall.verdict.bad,
          model.overall.verdict.excluded,
          "",
          "",
          "",
        ]),
      );
    });

    await spool.add("uptime-buckets.csv", `Every ${range.grain} bucket per component`, async (w) => {
      for await (const text of data.uptimeBucketLines()) await w.write(text);
    });

    const pdf = await data.pdf();
    if (pdf) await spool.add("uptime-report.pdf", "The uptime report PDF for the same period", (w) => w.write(pdf));

    await spool.add("slo-targets.json", "SLO targets in scope with their stored attainment", (w) =>
      w.write(JSON.stringify(data.slos, null, 2) + "\n"),
    );

    // ------------------------------------------------------------ monitoring gaps
    const gapRows: Array<{ tag: string; gap: Gap }> = [];
    const gapState = { monitorsWithGaps: 0, gapSeconds: 0, monitorsStartedLate: 0, truncated: false };
    {
      const nameByTag = new Map(data.monitors.map((m) => [m.tag, m.name]));
      let currentTag: string | null = null;
      let points: Array<{ start: number; total: number; noData: number }> = [];
      const seen = new Set<string>();
      const flush = () => {
        if (currentTag === null) return;
        seen.add(currentTag);
        const gaps = findGaps(points, range.from, range.to, data.hourlyStep);
        const real = gaps.filter((g) => g.reason !== "before-first-sample");
        if (gaps.some((g) => g.reason === "before-first-sample")) gapState.monitorsStartedLate++;
        if (real.length > 0) gapState.monitorsWithGaps++;
        for (const g of real) gapState.gapSeconds += g.to - g.from;
        if (gaps.length > MAX_GAPS_PER_MONITOR) gapState.truncated = true;
        for (const g of gaps.slice(0, MAX_GAPS_PER_MONITOR)) gapRows.push({ tag: currentTag, gap: g });
      };
      for await (const { tag, point } of data.hourlyBuckets()) {
        if (tag !== currentTag) {
          flush();
          currentTag = tag;
          points = [];
        }
        points.push(point);
      }
      flush();
      // A monitor with no bucket at all never appears in the stream.
      for (const component of model.components) {
        if (seen.has(component.monitor_tag)) continue;
        const gaps = findGaps([], range.from, range.to, data.hourlyStep);
        gapState.monitorsWithGaps++;
        for (const g of gaps) gapState.gapSeconds += g.to - g.from;
        for (const g of gaps) gapRows.push({ tag: component.monitor_tag, gap: g });
      }
      gapRows.sort((a, b) => a.tag.localeCompare(b.tag) || a.gap.from - b.gap.from);
      await spool.add("monitoring-gaps.csv", "Stretches with no usable samples, per component", async (w) => {
        await w.write(line(["monitor_tag", "monitor_name", "from_utc", "to_utc", "hours", "reason"]));
        for (const { tag, gap } of gapRows) {
          await w.write(
            line([
              tag,
              nameByTag.get(tag) ?? tag,
              iso(gap.from),
              iso(gap.to),
              hoursLabel(gap.to - gap.from),
              gap.reason,
            ]),
          );
        }
      });
    }

    // ------------------------------------------------------------ incidents
    await spool.add("incidents.csv", "Incident log for the period", async (w) => {
      await w.write(
        line([
          "id",
          "title",
          "severity",
          "source",
          "basis",
          "state",
          "started_at_utc",
          "detected_at_utc",
          "acknowledged_at_utc",
          "identified_at_utc",
          "mitigated_at_utc",
          "resolved_at_utc",
          "duration_seconds",
          "components",
          "notifications_suppressed",
          "postmortem_status",
        ]),
      );
      for (const i of data.incidents) {
        await w.write(
          line([
            i.id,
            i.title,
            i.severity,
            i.source,
            i.basis,
            i.state,
            iso(i.startedAt),
            isoOrEmpty(i.detectedAt),
            isoOrEmpty(i.acknowledgedAt),
            isoOrEmpty(i.identifiedAt),
            isoOrEmpty(i.mitigatedAt),
            isoOrEmpty(i.resolvedAt),
            i.durationSeconds,
            i.monitorTags.join(" "),
            i.suppressedNotifications ? "YES" : "NO",
            i.postmortem?.status ?? "",
          ]),
        );
      }
    });

    await spool.add("incident-timeline.csv", "Every update posted on each incident, oldest first", async (w) => {
      await w.write(line(["incident_id", "at_utc", "state", "comment_status", "text"]));
      for (const i of data.incidents) {
        for (const c of [...i.comments].sort((a, b) => a.at - b.at)) {
          await w.write(line([i.id, iso(c.at), c.state, c.status, c.comment]));
        }
      }
    });

    await spool.add("postmortems.json", "Postmortems with root cause and action items, whatever their status", (w) =>
      w.write(
        JSON.stringify(
          data.incidents
            .filter((i) => i.postmortem !== null)
            .map((i) => {
              const p = i.postmortem!;
              return {
                incident_id: i.id,
                status: p.status,
                title: p.title,
                summary: p.summary,
                root_cause: p.root_cause,
                impact: p.impact_description,
                resolution: p.resolution,
                body_md: p.body_md,
                action_items: parseJson(p.action_items) ?? [],
                timeline_source: p.timeline_source,
                timeline_custom: parseJson(p.timeline_custom) ?? [],
                published_at: p.published_at,
              };
            }),
          null,
          2,
        ) + "\n",
      ),
    );

    await spool.add("incident-metrics.json", "Time to detect, acknowledge and resolve, with counts", (w) =>
      w.write(JSON.stringify(data.incidentMetrics, null, 2) + "\n"),
    );

    // ------------------------------------------------------------ maintenance
    await spool.add("maintenance.csv", "Maintenance occurrences overlapping the period", async (w) => {
      await w.write(
        line([
          "event_id",
          "maintenance_id",
          "title",
          "status",
          "start_utc",
          "end_utc",
          "duration_seconds",
          "components",
          "suppress_alerts",
          "description",
        ]),
      );
      for (const e of data.maintenance) {
        await w.write(
          line([
            e.eventId,
            e.maintenanceId,
            e.title,
            e.status,
            iso(e.startedAt),
            iso(e.endedAt),
            e.endedAt - e.startedAt,
            e.components === null ? "ALL" : e.components.join(" "),
            e.suppressAlerts,
            e.description,
          ]),
        );
      }
    });
    await spool.add("maintenance-updates.csv", "Progress posts on each maintenance occurrence", async (w) => {
      await w.write(line(["event_id", "at_utc", "event_status", "text"]));
      for (const e of data.maintenance) {
        for (const u of e.updates) await w.write(line([e.eventId, iso(u.at), u.eventStatus, u.text]));
      }
    });

    // ------------------------------------------------------------ monitors and audit
    await spool.add("monitors.csv", "Monitors in scope as configured at export time", async (w) => {
      await w.write(line(["monitor_tag", "monitor_name", "type", "category", "cron", "hidden", "status"]));
      for (const m of data.monitors) {
        await w.write(line([m.tag, m.name, m.type, m.category, m.cron, m.hidden ? "YES" : "NO", m.status]));
      }
    });

    let auditRows = 0;
    {
      const trail = new SpoolWriter(path.join(dir, "audit.part"));
      const changes = new SpoolWriter(path.join(dir, "changes.part"));
      try {
        await trail.write(line([...AUDIT_COLUMNS]));
        await changes.write(line([...MONITOR_CHANGE_COLUMNS]));
        for await (const row of data.auditRows()) {
          auditRows++;
          await trail.write(
            line([
              row.id,
              row.ts,
              iso(row.ts),
              row.org_id,
              row.request_id,
              row.actor_type,
              row.actor_id,
              row.actor_label,
              row.action,
              row.permission,
              row.target_type,
              row.target_id,
              row.outcome,
              row.status_code,
              row.ip,
              row.user_agent,
              row.before_json,
              row.after_json,
              row.meta_json,
            ]),
          );
          if (isMonitorChange(row.action)) {
            await changes.write(
              line([
                iso(row.ts),
                row.actor_type,
                row.actor_label,
                row.action,
                row.target_id,
                row.outcome,
                row.before_json,
                row.after_json,
              ]),
            );
          }
        }
      } catch (error) {
        trail.destroy();
        changes.destroy();
        throw error;
      }
      const trailHash = await trail.close();
      const changesHash = await changes.close();
      spool.files.push({
        path: "audit-trail.csv",
        bytes: trail.bytes,
        sha256: trailHash,
        description: "Every audit row of the organisation in the period, unfiltered",
        file: trail.file,
      });
      spool.files.push({
        path: "monitor-changes.csv",
        bytes: changes.bytes,
        sha256: changesHash,
        description: "The audit rows that concern a monitor, as a convenience view of audit-trail.csv",
        file: changes.file,
      });
    }

    // ------------------------------------------------------------ what it does not show
    const maintenanceIntervals = data.maintenance
      .filter((e) => e.status !== "CANCELLED")
      .map((e) => ({ from: e.startedAt, to: e.endedAt }));
    const limitations = buildLimitations({
      range,
      gaps: gapState,
      maintenance: {
        occurrences: data.maintenance.filter((e) => e.status !== "CANCELLED").length,
        seconds: unionSeconds(maintenanceIntervals, range.from, range.to),
        excludedFromAttainment: data.terms.excludeMaintenance,
        excludedSamples: model.components.reduce((sum, c) => sum + c.verdict.excluded, 0),
      },
      incidents: {
        total: data.incidents.length,
        backfilledIds: data.incidents.filter((i) => i.source === "BACKFILL").map((i) => i.id),
        reportedCount: data.incidents.filter((i) => i.basis === "REPORTED").length,
        truncated: data.incidentsTruncated,
      },
      audit: { earliestTs: data.auditEarliestTs, rows: auditRows },
      slo: { targets: data.slos.length },
    });

    const evidence = {
      schema: EVIDENCE_SCHEMA,
      generated_at: data.generatedAt,
      generated_at_utc: iso(data.generatedAt),
      generator: data.generator,
      organisation: data.org,
      period: { from: range.from, to: range.to, from_utc: iso(range.from), to_utc: iso(range.to), timezone: "UTC" },
      scope: data.scope,
      terms: {
        exclude_maintenance: data.terms.excludeMaintenance,
        degraded_counts_as_bad: data.terms.degradedCountsAsBad,
        grain: range.grain,
      },
      attainment: {
        overall_percent: model.overall.uptimePercent,
        components: model.components.map((c) => ({
          monitor_tag: c.monitor_tag,
          monitor_name: c.monitor_name,
          uptime_percent: c.uptimePercent,
        })),
      },
      slo_targets: data.slos,
      counts: {
        components: model.components.length,
        incidents: data.incidents.length,
        postmortems: data.incidents.filter((i) => i.postmortem !== null).length,
        maintenance_occurrences: data.maintenance.length,
        audit_rows: auditRows,
        monitoring_gap_rows: gapRows.length,
      },
      limitations,
    };
    await spool.add("evidence.json", "The cover in machine-readable form", (w) =>
      w.write(JSON.stringify(evidence, null, 2) + "\n"),
    );
    await spool.add("cover.md", "Scope statement and what the evidence does not show", (w) =>
      w.write(renderCover(data, limitations, auditRows)),
    );

    // ------------------------------------------------------------ manifest and signature
    spool.files.sort((a, b) => a.path.localeCompare(b.path));
    const manifest: Manifest = {
      schema: EVIDENCE_SCHEMA,
      generated_at: data.generatedAt,
      generated_at_utc: iso(data.generatedAt),
      generator: data.generator,
      organisation: data.org,
      period: { from: range.from, to: range.to, from_utc: iso(range.from), to_utc: iso(range.to) },
      scope: data.scope,
      signature: options.privateKey ? "ed25519" : "none",
      signing_key_id: null,
      files: spool.files.map(({ path: p, bytes, sha256, description }) => ({ path: p, bytes, sha256, description })),
    };
    let signature: ManifestSignature | null = null;
    // The key id is part of what is signed, so it goes in before the signature is made.
    if (options.privateKey) manifest.signing_key_id = keyIdOf(createPublicKey(options.privateKey));
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
    if (options.privateKey) signature = signManifest(manifestBytes, options.privateKey);

    const entries: TarEntry[] = spool.files.map((f) => ({
      name: f.path,
      size: f.bytes,
      mtime: data.generatedAt,
      read: () => fs.createReadStream(f.file),
    }));
    entries.push({
      name: "manifest.json",
      size: manifestBytes.length,
      mtime: data.generatedAt,
      read: async function* () {
        yield manifestBytes;
      },
    });
    if (signature) {
      const sigBytes = Buffer.from(JSON.stringify(signature, null, 2) + "\n", "utf8");
      entries.push({
        name: "manifest.sig",
        size: sigBytes.length,
        mtime: data.generatedAt,
        read: async function* () {
          yield sigBytes;
        },
      });
    }

    return { entries, manifest, limitations, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** The gzip-compressed tar of an archive. Cleans the spool up when the stream ends or fails. */
export function archiveStream(archive: EvidenceArchive): Readable {
  const tar = Readable.from(tarStream(archive.entries));
  const gzip = createGzip();
  tar.on("error", (error) => gzip.destroy(error));
  gzip.on("close", () => {
    // A consumer that walks away leaves the tar generator holding open files.
    tar.destroy();
    archive.cleanup();
  });
  return tar.pipe(gzip);
}

function renderCover(data: EvidenceData, limitations: Limitation[], auditRows: number): string {
  const { range, model } = data;
  const pct = (v: number | null) => (v === null ? "no data" : `${v.toFixed(4)}%`);
  const lines: string[] = [];
  lines.push(`# Evidence for ${data.org.name}`, "");
  lines.push(`Period: ${iso(range.from)} to ${iso(range.to)} (UTC)`);
  lines.push(`Scope: ${data.scope.label} (${data.scope.type}${data.scope.ref ? `: ${data.scope.ref}` : ""})`);
  lines.push(`Generated: ${iso(data.generatedAt)}${data.generator ? ` by Kener ${data.generator}` : ""}`);
  lines.push(
    `Maintenance windows: ${data.terms.excludeMaintenance ? "excluded from attainment" : "counted in attainment"}`,
    `Degraded: ${data.terms.degradedCountsAsBad ? "counts as down" : "counts as up"}`,
    "",
  );
  lines.push(
    "## Attainment",
    "",
    `Overall: ${pct(model.overall.uptimePercent)} across ${model.components.length} component(s).`,
    "",
  );
  if (data.slos.length > 0) {
    lines.push("| Objective | Target | Attained | Window |", "| --- | --- | --- | --- |");
    for (const s of data.slos) {
      lines.push(`| ${s.name} | ${s.objectivePercent}% | ${pct(s.uptimePercent)} | ${s.windowLabel} |`);
    }
    lines.push("");
  } else {
    lines.push("No SLO objective applies to this scope.", "");
  }
  lines.push(
    "## Contents",
    "",
    `- ${data.incidents.length} incident(s), ${data.incidents.filter((i) => i.postmortem).length} with a postmortem`,
    `- ${data.maintenance.length} maintenance occurrence(s)`,
    `- ${auditRows} audit row(s)`,
    "- manifest.json lists every file with its SHA-256",
    "",
    "## What this evidence does not show",
    "",
  );
  for (const l of limitations) lines.push(`- ${l.severity === "warning" ? "**Warning.** " : ""}${l.message}`);
  lines.push("");
  return lines.join("\n");
}

import { json, type RequestHandler } from "@sveltejs/kit";
import { Readable } from "node:stream";
import { GetMinuteStartNowTimestampUTC } from "$lib/server/tool";
import { auditEvidenceExport } from "$lib/server/audit/events";
import { ReportUnavailableError } from "$lib/server/reports/reportData";
import { archiveStream, createEvidenceArchive } from "$lib/server/evidence/bundle";
import { gatherEvidence } from "$lib/server/evidence/source";
import {
  EvidenceRequestError,
  evidenceFilename,
  parseEvidenceRequest,
  signingKeyFromEnv,
} from "$lib/server/evidence/request";

/**
 * GET /api/v5/evidence?from=&to=&scope_type=&scope_ref=&grain=
 *
 * One archive (`.tar.gz`) holding the period's uptime attainment, incident log
 * with timelines and postmortems, maintenance, monitor changes and the audit
 * trail, a cover that says what none of it shows, and a manifest of SHA-256
 * hashes, signed when the instance has a signing key (J5).
 *
 * `from` and `to` are required, as dates (`2026-01-01`) or UTC seconds. The
 * permission is `evidence.export`, not `reports.read`: the archive carries the
 * audit trail, and a key that may pull an uptime PDF must not read it.
 *
 * Building it reads the whole period, so it is slow for a long one. The same
 * archive comes from `node build/evidence.js export` without an HTTP timeout.
 */
export const GET: RequestHandler = async (event) => {
  const { url, locals } = event;
  let request;
  try {
    request = parseEvidenceRequest(url.searchParams);
  } catch (error) {
    if (error instanceof EvidenceRequestError) {
      return json({ error: { code: "BAD_REQUEST", message: error.message } }, { status: 400 });
    }
    throw error;
  }

  auditEvidenceExport(event, locals.apiKey ? { id: locals.apiKey.id, name: locals.apiKey.name } : null, {
    from: request.from,
    to: request.to,
    scopeType: request.scopeType,
    scopeRef: request.scopeRef,
  });

  try {
    const now = GetMinuteStartNowTimestampUTC();
    const data = await gatherEvidence(request, now);
    const archive = await createEvidenceArchive(data, { privateKey: signingKeyFromEnv() });
    return new Response(Readable.toWeb(archiveStream(archive)) as ReadableStream<Uint8Array>, {
      headers: {
        "content-type": "application/gzip",
        "content-disposition": `attachment; filename="${evidenceFilename(request)}"`,
        "cache-control": "no-store",
      },
    });
  } catch (error) {
    if (error instanceof ReportUnavailableError) {
      return json({ error: { code: "UNAVAILABLE", message: error.message } }, { status: 503 });
    }
    throw error;
  }
};

import type { RequestEvent } from "@sveltejs/kit";
import db from "../db/db.js";
import { currentOrgIdOrDefault, runAcrossOrgs, runWithOrg } from "../db/orgContext.js";
import { record } from "../audit/writer.js";
import { GetNowTimestampUTC } from "../tool.js";
import type { AuditOutcome } from "../types/db.js";
import { AuthenticateScimToken, TouchScimToken } from "./token.js";
import { SCIM_CONTENT_TYPE, ScimError, errorBody, parsePatch, type PatchOperation } from "./protocol.js";

/**
 * KENER-166. The one door every SCIM route goes through.
 *
 * The routes live in their own `(scim)` group, so `apiAuthHandle` (which
 * guards `(api)`) never sees them and no API key reaches them. Here the bearer
 * token is checked, its org entered, and every write audited with its outcome,
 * refusals and failures included.
 */

/** Larger than any user or group a provider sends; a bigger body is refused unread. */
const MAX_BODY_BYTES = 256 * 1024;

export interface ScimContext {
  orgId: number;
  tokenId: number;
  /** `https://host/api/scim/v2`, for `meta.location`. */
  baseUrl: string;
  url: URL;
  /** The parsed JSON body. */
  body: () => Promise<unknown>;
  patchOps: () => Promise<PatchOperation[]>;
}

/** What a write handler reports, so the audit row can say what it did. */
export interface ScimWriteOutcome {
  status: number;
  body: Record<string, unknown> | null;
  targetId: number;
  meta?: Record<string, unknown>;
}

export function scimResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  if (status === 204) return new Response(null, { status });
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": `${SCIM_CONTENT_TYPE}; charset=utf-8`, ...headers },
  });
}

function scimErrorResponse(status: number, detail: string, scimType?: ScimError["scimType"]): Response {
  const headers: Record<string, string> = status === 401 ? { "www-authenticate": 'Bearer realm="SCIM"' } : {};
  return scimResponse(errorBody(status, detail, scimType), status, headers);
}

function baseUrlOf(url: URL): string {
  const marker = "/api/scim/v2";
  const at = url.pathname.indexOf(marker);
  return `${url.origin}${at >= 0 ? url.pathname.slice(0, at + marker.length) : marker}`;
}

function clientAddress(event: RequestEvent): string | null {
  try {
    return event.getClientAddress();
  } catch {
    return null;
  }
}

async function readJson(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw new ScimError(413, "Request body too large");
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new ScimError(413, "Request body too large");
  try {
    return JSON.parse(text);
  } catch {
    throw new ScimError(400, "Body is not valid JSON", "invalidSyntax");
  }
}

function audit(
  event: RequestEvent,
  args: {
    orgId: number;
    tokenId: number | null;
    action: string;
    targetType: string | null;
    targetId: string | null;
    outcome: AuditOutcome;
    status: number;
    meta: Record<string, unknown>;
  },
): void {
  record({
    org_id: args.orgId,
    ts: GetNowTimestampUTC(),
    request_id: event.locals.requestId ?? null,
    actor_type: "scim",
    actor_id: args.tokenId === null ? null : String(args.tokenId),
    actor_label: "SCIM",
    action: args.action,
    permission: null,
    target_type: args.targetType,
    target_id: args.targetId,
    outcome: args.outcome,
    status_code: args.status,
    ip: clientAddress(event),
    user_agent: event.request.headers.get("user-agent"),
    before_json: null,
    after_json: null,
    meta_json: JSON.stringify(args.meta),
  });
}

function bearer(event: RequestEvent): string | null {
  const header = event.request.headers.get("authorization");
  const match = header ? /^Bearer\s+(\S+)\s*$/i.exec(header) : null;
  return match ? match[1] : null;
}

type Handler = (ctx: ScimContext) => Promise<Response>;

/** Authenticates, enters the token's org and turns a thrown `ScimError` into a SCIM error body. */
export async function withScim(event: RequestEvent, handler: Handler): Promise<Response> {
  const token = bearer(event);
  const principal = token ? await AuthenticateScimToken(token) : null;
  if (!principal) {
    // The org is the host's here, which is the tenant the attempt was aimed at.
    // The token itself is never recorded.
    audit(event, {
      orgId: currentOrgIdOrDefault(),
      tokenId: null,
      action: "scim.auth",
      targetType: null,
      targetId: null,
      outcome: "denied",
      status: 401,
      meta: { reason: token ? "invalid_token" : "missing_bearer_token", path: event.url.pathname },
    });
    return scimErrorResponse(401, "A valid SCIM bearer token is required");
  }

  const org = await runAcrossOrgs(() => db.getOrgById(principal.orgId));
  if (!org || org.status !== "ACTIVE") return scimErrorResponse(403, "This organisation is not active");

  return await runWithOrg(principal.orgId, async () => {
    await TouchScimToken(principal.id);
    let parsed: unknown;
    let read = false;
    const ctx: ScimContext = {
      orgId: principal.orgId,
      tokenId: principal.id,
      baseUrl: baseUrlOf(event.url),
      url: event.url,
      body: async () => {
        if (!read) {
          parsed = await readJson(event.request);
          read = true;
        }
        return parsed;
      },
      patchOps: async () => parsePatch(await ctx.body()),
    };
    try {
      return await handler(ctx);
    } catch (error) {
      if (error instanceof ScimError) return scimErrorResponse(error.status, error.message, error.scimType);
      console.error("scim: request failed:", error);
      return scimErrorResponse(500, "Internal error");
    }
  });
}

/**
 * Runs a write and audits it, whatever happens.
 *
 * Refusals (4xx) are recorded as `denied` with the detail the client was told;
 * failures as `error`. The target is the user or group id when the request
 * named one.
 */
export async function scimWrite(
  event: RequestEvent,
  ctx: ScimContext,
  action: string,
  target: { type: "user" | "group"; id: string | null },
  write: () => Promise<ScimWriteOutcome>,
): Promise<Response> {
  try {
    const result = await write();
    audit(event, {
      orgId: ctx.orgId,
      tokenId: ctx.tokenId,
      action,
      targetType: target.type,
      targetId: String(result.targetId),
      outcome: "ok",
      status: result.status,
      meta: result.meta ?? {},
    });
    const headers: Record<string, string> =
      result.status === 201 && result.body?.meta
        ? { location: String((result.body.meta as Record<string, unknown>).location ?? "") }
        : {};
    return scimResponse(result.body, result.status, headers);
  } catch (error) {
    const status = error instanceof ScimError ? error.status : 500;
    audit(event, {
      orgId: ctx.orgId,
      tokenId: ctx.tokenId,
      action,
      targetType: target.type,
      targetId: target.id,
      outcome: status < 500 ? "denied" : "error",
      status,
      meta: { detail: error instanceof ScimError ? error.message : "internal error" },
    });
    throw error;
  }
}

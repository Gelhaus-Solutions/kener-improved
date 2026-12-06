import GC from "../../src/lib/global-constants.js";
import { DefaultAPIEval } from "../../src/lib/anywhere.js";
import type { FleetCheck, FleetOutcome } from "../../src/lib/server/probes/fleet/wire.js";

/**
 * One HTTP check, run from inside a Durable Object (KENER-112).
 *
 * This is deliberately not `apiCall`: that class rides axios, node:http2 and a
 * QuickJS sandbox, none of which exist in a Worker. It reproduces the verdict
 * of an API monitor whose eval is the default one, and **rejects everything it
 * cannot reproduce** instead of approximating it. A rejected check is run by
 * Kener some other way, so a monitor never silently reports a different
 * question than the one it was configured with.
 */

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 5;
/** Reading stops here; the check measures time to the end of the body, not the body. */
const MAX_BODY_BYTES = 5_000_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Dropped when a redirect leaves the origin, as a browser or follow-redirects would. */
const ORIGIN_BOUND_HEADERS = ["authorization", "cookie", "proxy-authorization"];

export interface CheckDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
  /**
   * Subrequests this invocation may still make, shared by every check in it.
   * Workers cap them per invocation, and each redirect hop is one.
   */
  budget: { remaining: number };
}

class Reject extends Error {}

function normalise(source: string): string {
  return source.replace(/\s+/g, " ").trim();
}

const DEFAULT_EVAL = normalise(DefaultAPIEval);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

/** What the default API eval makes of a status code. */
function defaultVerdict(statusCode: number): string {
  const family = Math.floor(statusCode / 100);
  return statusCode === 429 || (family >= 2 && family <= 3) ? GC.UP : GC.DOWN;
}

function unsupportedOption(td: Record<string, unknown>): string | null {
  if (present(td.eval) && normalise(String(td.eval)) !== DEFAULT_EVAL) return "a custom eval cannot run in the fleet";
  if (td.allowSelfSignedCert === true) return "self-signed certificates cannot be accepted in the fleet";
  if (present(td.proxy) && String(td.proxy).trim() !== "") return "a proxy cannot be used in the fleet";
  if (td.http_version === "2") return "HTTP/2 cannot be forced in the fleet";
  if (present(td.tls_min_version) || present(td.tls_max_version)) return "TLS versions cannot be pinned in the fleet";
  if (present(td.client_cert) || present(td.client_key)) return "client certificates cannot be used in the fleet";
  return null;
}

function buildHeaders(td: Record<string, unknown>): Headers {
  const headers = new Headers({ "User-Agent": "Kener/fleet", Accept: "*/*" });
  if (Array.isArray(td.headers)) {
    for (const entry of td.headers) {
      if (!isRecord(entry) || typeof entry.key !== "string" || entry.key.trim() === "") continue;
      try {
        headers.set(entry.key.trim(), String(entry.value ?? ""));
      } catch {
        // A header name or value the platform refuses is skipped, as axios would drop it.
      }
    }
  }
  return headers;
}

/** Reads the body to the end so the latency covers it, and throws the bytes away. */
async function drain(response: Response): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  let read = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      read += value?.byteLength ?? 0;
      if (read > MAX_BODY_BYTES) {
        await reader.cancel();
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function outcomeOf(check: FleetCheck, result: Extract<FleetOutcome, { kind: "result" }>["result"]): FleetOutcome {
  return { id: check.id, monitor_tag: check.monitor_tag, ts: check.ts, kind: "result", result };
}

function reject(check: FleetCheck, reason: string): FleetOutcome {
  return { id: check.id, monitor_tag: check.monitor_tag, ts: check.ts, kind: "reject", reason };
}

export async function runCheck(check: FleetCheck, deps: CheckDeps): Promise<FleetOutcome> {
  if (check.monitor_type !== "API") return reject(check, `the fleet cannot run ${check.monitor_type} monitors`);
  if (!isRecord(check.type_data)) return reject(check, "the monitor has no configuration");

  const td = check.type_data;
  const unsupported = unsupportedOption(td);
  if (unsupported) return reject(check, unsupported);

  const method = (typeof td.method === "string" && td.method.trim() ? td.method : "GET").toUpperCase();
  const body = typeof td.body === "string" && td.body !== "" ? td.body : undefined;
  if (body !== undefined && (method === "GET" || method === "HEAD")) {
    return reject(check, `a ${method} request with a body cannot be sent from the fleet`);
  }

  let url: URL;
  try {
    url = new URL(typeof td.url === "string" ? td.url : "");
  } catch {
    return outcomeOf(check, { status: GC.DOWN, latency: 0, type: GC.ERROR, error_message: "The URL is not valid" });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return outcomeOf(check, {
      status: GC.DOWN,
      latency: 0,
      type: GC.ERROR,
      error_message: `Only http and https URLs can be checked, not ${url.protocol}`,
    });
  }

  const configuredTimeout = Number(td.timeout);
  const timeoutMs = Math.min(
    Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : DEFAULT_TIMEOUT_MS,
    check.timeout_ms,
    MAX_TIMEOUT_MS,
  );
  const follow = td.follow_redirects !== false;
  const configuredMax = Number(td.max_redirects);
  const maxRedirects = follow
    ? Number.isInteger(configuredMax) && configuredMax >= 0
      ? configuredMax
      : DEFAULT_MAX_REDIRECTS
    : 0;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = deps.now();
  let statusCode = 500;
  let errorMessage = "";
  let timedOut = false;

  try {
    let headers = buildHeaders(td);
    let hopMethod = method;
    let hopBody = body;
    let hops = 0;

    for (;;) {
      if (deps.budget.remaining <= 0) throw new Reject("the invocation's subrequest budget is spent");
      deps.budget.remaining -= 1;

      const response = await deps.fetch(url.toString(), {
        method: hopMethod,
        headers,
        body: hopBody,
        redirect: "manual",
        signal: controller.signal,
      });

      const location = response.headers.get("location");
      if (REDIRECT_STATUSES.has(response.status) && location && maxRedirects > 0) {
        await response.body?.cancel();
        if (hops >= maxRedirects) {
          errorMessage = "Maximum number of redirects exceeded";
          break;
        }
        hops += 1;
        const next = new URL(location, url);
        if (next.protocol !== "http:" && next.protocol !== "https:") {
          errorMessage = `Redirected to an unsupported protocol ${next.protocol}`;
          break;
        }
        if (next.origin !== url.origin) {
          headers = new Headers(headers);
          for (const name of ORIGIN_BOUND_HEADERS) headers.delete(name);
        }
        // 301 and 302 turn a POST into a GET, 303 turns anything but HEAD into one;
        // 307 and 308 keep the method and body.
        const toGet =
          response.status === 303
            ? hopMethod !== "HEAD"
            : (response.status === 301 || response.status === 302) && hopMethod === "POST";
        if (toGet) {
          hopMethod = "GET";
          hopBody = undefined;
        }
        url = next;
        continue;
      }

      await drain(response);
      statusCode = response.status;
      break;
    }
  } catch (error) {
    if (error instanceof Reject) {
      clearTimeout(timer);
      return reject(check, error.message);
    }
    if (controller.signal.aborted) {
      timedOut = true;
      errorMessage = "Request timed out";
    } else {
      errorMessage = error instanceof Error && error.message ? error.message : "Unknown error";
    }
  } finally {
    clearTimeout(timer);
  }

  const latency = Math.round(deps.now() - started);
  const result = {
    status: defaultVerdict(statusCode),
    latency,
    type: timedOut ? GC.TIMEOUT : GC.REALTIME,
    ...(errorMessage ? { error_message: errorMessage } : {}),
  };
  return outcomeOf(check, result);
}

/** Runs a batch together; wall-clock is the slowest check, not the sum. */
export function runChecks(checks: FleetCheck[], deps: CheckDeps): Promise<FleetOutcome[]> {
  return Promise.all(checks.map((check) => runCheck(check, deps)));
}

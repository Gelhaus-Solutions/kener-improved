import type { ApiMonitorTypeData } from "../types/monitor.js";

/**
 * KENER-76 (B9). Per-monitor protocol control for API monitors: force HTTP/2
 * (h2 over https, h2c over http), pin the TLS version, and present a client
 * certificate.
 *
 * HTTP/3 is not offered: Node has no stable QUIC client.
 *
 * HTTP/2 goes through axios's own HTTP/2 transport, which uses neither the
 * agents nor follow-redirects: it connects directly and returns a redirect as
 * the response. So a monitor that would go through a proxy is refused rather
 * than silently sent around it.
 */

export const TLS_VERSIONS = ["TLSv1.2", "TLSv1.3"] as const;
export type TlsVersion = (typeof TLS_VERSIONS)[number];

export const HTTP_VERSIONS = ["1.1", "2"] as const;
export type HttpVersion = (typeof HTTP_VERSIONS)[number];

const SECRET_REFERENCE = /^\$[A-Za-z_][A-Za-z0-9_]*$/;

export interface ApiProtocol {
  httpVersion: 1 | 2;
  tls: { minVersion?: TlsVersion; maxVersion?: TlsVersion; cert?: string; key?: string };
}

type Secrets = Array<{ find: string; replace: string | undefined }>;
type ProtocolFields = Pick<
  ApiMonitorTypeData,
  "http_version" | "tls_min_version" | "tls_max_version" | "client_cert" | "client_key" | "proxy"
>;

const isTlsVersion = (v: unknown): v is TlsVersion => (TLS_VERSIONS as readonly unknown[]).includes(v);
const blank = (v: unknown): boolean => v === undefined || v === null || v === "";

/**
 * What is wrong with the settings, or null. `resolved` is the check-time view,
 * where a probe receives the client certificate and key as PEM.
 */
export function protocolConfigError(td: ProtocolFields | null | undefined, resolved = false): string | null {
  if (!td) return null;
  if (!blank(td.http_version) && !(HTTP_VERSIONS as readonly unknown[]).includes(td.http_version)) {
    return `http_version must be one of: ${HTTP_VERSIONS.join(", ")}`;
  }
  for (const field of ["tls_min_version", "tls_max_version"] as const) {
    if (!blank(td[field]) && !isTlsVersion(td[field])) {
      return `${field} must be one of: ${TLS_VERSIONS.join(", ")}`;
    }
  }
  if (
    isTlsVersion(td.tls_min_version) &&
    isTlsVersion(td.tls_max_version) &&
    TLS_VERSIONS.indexOf(td.tls_min_version) > TLS_VERSIONS.indexOf(td.tls_max_version)
  ) {
    return "tls_min_version must not be above tls_max_version";
  }
  if (blank(td.client_cert) !== blank(td.client_key)) {
    return "client_cert and client_key go together";
  }
  for (const field of ["client_cert", "client_key"] as const) {
    const value = td[field];
    if (blank(value)) continue;
    const ok =
      typeof value === "string" && (SECRET_REFERENCE.test(value) || (resolved && value.includes("-----BEGIN")));
    if (!ok) {
      return `${field} must be a $SECRET reference such as $CLIENT_KEY, never the PEM itself`;
    }
  }
  if (td.http_version === "2" && typeof td.proxy === "string" && td.proxy.trim() !== "") {
    return "HTTP/2 connects directly and cannot use a proxy";
  }
  return null;
}

/**
 * A PEM from a resolved secret. Environment files often hold it on one line
 * with `\n` escapes; those become newlines.
 */
function pemFrom(value: string): string {
  return value.includes("-----BEGIN") ? value.replace(/\\n/g, "\n") : value;
}

/**
 * Resolves `$NAME` against the monitor's secrets. A value that is already a PEM
 * passes through: that is how `type_data` reaches a remote probe, secret-resolved.
 */
function resolveSecret(field: string, value: string, secrets: Secrets): string {
  if (SECRET_REFERENCE.test(value)) {
    const found = secrets.find((s) => s.find === value)?.replace;
    if (found === undefined || found === "") throw new Error(`${field} names ${value}, which is not set`);
    return pemFrom(found);
  }
  if (value.includes("-----BEGIN")) return pemFrom(value);
  throw new Error(`${field} must be a $SECRET reference`);
}

/**
 * The protocol settings a check uses, or the reason it must not run.
 *
 * `envProxy` says whether the process environment would send this request
 * through a proxy; HTTP/2 refuses then too.
 */
export function resolveApiProtocol(
  td: ProtocolFields,
  url: string,
  secrets: Secrets,
  envProxy: boolean,
): ApiProtocol | { error: string } {
  const configError = protocolConfigError(td, true);
  if (configError) return { error: configError };

  const httpVersion = td.http_version === "2" ? 2 : 1;
  if (httpVersion === 2 && envProxy) {
    return { error: "HTTP/2 connects directly and cannot use the proxy set in the environment" };
  }

  const tls: ApiProtocol["tls"] = {};
  if (isTlsVersion(td.tls_min_version)) tls.minVersion = td.tls_min_version;
  if (isTlsVersion(td.tls_max_version)) tls.maxVersion = td.tls_max_version;

  if (typeof td.client_cert === "string" && typeof td.client_key === "string" && td.client_cert && td.client_key) {
    if (!/^https:\/\//i.test(url.trim())) return { error: "A client certificate needs an https:// URL" };
    try {
      tls.cert = resolveSecret("client_cert", td.client_cert, secrets);
      tls.key = resolveSecret("client_key", td.client_key, secrets);
    } catch (err) {
      return { error: (err as Error).message };
    }
  }

  return { httpVersion, tls };
}

/** Whether the process environment would proxy this URL (HTTP_PROXY / HTTPS_PROXY, minus NO_PROXY). */
export function envProxyApplies(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const proxy =
    parsed.protocol === "https:"
      ? (env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy)
      : (env.HTTP_PROXY ?? env.http_proxy);
  if (!proxy) return false;
  const noProxy = (env.NO_PROXY ?? env.no_proxy ?? "")
    .split(/[\s,]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const bypassed = noProxy.some((entry) => {
    if (entry === "*") return true;
    const domain = entry.split(":")[0].replace(/^\./, "");
    return host === domain || host.endsWith(`.${domain}`);
  });
  return !bypassed;
}

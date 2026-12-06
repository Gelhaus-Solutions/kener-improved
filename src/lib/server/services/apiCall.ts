import axios, { type AxiosRequestConfig } from "axios";
import { GetRequiredSecrets, ReplaceAllOccurrences } from "../tool.js";
import { plaintextSecretRefusal, redirectWouldLeak, plaintextSecretError } from "./secretTransport.js";
import GC from "../../global-constants.js";
import { DefaultAPIEval } from "../../anywhere.js";
import version from "../../version.js";
import { AxiosProxyConfig } from "../proxy.js";
import { performance } from "node:perf_hooks";
import { RunMonitorEval } from "./evalSandbox.js";
import { envProxyApplies, resolveApiProtocol } from "./apiProtocol.js";
import type { ApiMonitor, EvalResponse, MonitoringResult } from "../types/monitor.js";
import { definedVariables, extractValue, renderTemplate, stepsConfigError, type ApiStep } from "../../apiSteps.js";

type SendResult =
  | { refusal: string }
  | {
      statusCode: number;
      latency: number;
      errorMessage: string;
      resp: string;
      headers: Record<string, unknown>;
      timeoutError: boolean;
    };

class ApiCall {
  monitor: ApiMonitor;
  envSecrets: Array<{ find: string; replace: string | undefined }>;

  constructor(monitor: ApiMonitor) {
    this.monitor = monitor;
    // Read type_data defensively: a malformed monitor (missing type_data) must
    // be reported by execute() as an ERROR result, so the constructor must not
    // throw before execute() ever runs.
    const td = monitor.type_data;
    this.envSecrets = GetRequiredSecrets(
      `${td?.url ?? ""} ${td?.body || ""} ${td?.proxy ?? ""} ${JSON.stringify(td?.headers || [])} ${JSON.stringify(td?.steps || [])} ${td?.client_cert ?? ""} ${td?.client_key ?? ""}`,
    );
  }

  /** The secrets the config names, applied to the text between variables. */
  private withSecrets = (text: string): string => {
    let out = text;
    for (const secret of this.envSecrets) {
      if (secret.replace === undefined) continue;
      out = ReplaceAllOccurrences(out, secret.find, secret.replace);
    }
    return out;
  };

  /**
   * One request: the monitored one or a step. Everything it reads from the
   * monitor (proxy, TLS, redirects) is shared, so a flow is one network setup.
   */
  private async send(
    spec: {
      url: string;
      method: string;
      headers?: Array<{ key: string; value: string }>;
      body?: string;
      timeout: number;
    },
    variables: Record<string, string>,
    known: ReadonlySet<string>,
  ): Promise<SendResult> {
    const td = this.monitor.type_data;
    const render = (text: string) => renderTemplate(text, variables, known, this.withSecrets);

    let body = spec.body;
    let url = spec.url;
    let proxy = td.proxy;
    if (!!body) body = render(body);
    if (!!url) url = render(url);
    if (!!proxy) proxy = this.withSecrets(proxy);

    // A value taken from a response is a credential once it is sent on: it follows the same rule as a secret.
    const usesVariables =
      known.size > 0 &&
      [spec.url, spec.body ?? "", JSON.stringify(spec.headers ?? [])].some((text) =>
        [...known].some((name) => new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`).test(text)),
      );
    const bindings = usesVariables
      ? [...this.envSecrets, ...Object.values(variables).map((replace) => ({ find: "", replace }))]
      : this.envSecrets;

    // I6. Refuse before anything is sent, on the *resolved* URL: substitution can
    // change the host, so the scheme that matters is the one the request will
    // actually use. Recorded as an ERROR result rather than thrown, so the minute
    // gets a row saying what happened instead of a hole in the timeline.
    const refusal = plaintextSecretRefusal({ url, secrets: bindings, typeData: td });
    if (refusal) return { refusal };

    // KENER-76. HTTP version, TLS pinning and the client certificate.
    const ownProxy = typeof proxy === "string" && proxy.trim() !== "";
    const protocol = resolveApiProtocol(td, url, this.envSecrets, !ownProxy && envProxyApplies(url));
    if ("error" in protocol) return { refusal: protocol.error };
    const tls = { rejectUnauthorized: !td.allowSelfSignedCert, ...protocol.tls };

    // Substitute into each header key/value individually - never into a JSON
    // blob, which a secret value could corrupt and drop the whole set.
    const axiosHeaders: Record<string, string> = { "User-Agent": `Kener/${version()}`, Accept: "*/*" };
    for (const header of spec.headers ?? []) {
      if (!header || !header.key) continue;
      axiosHeaders[render(header.key)] = render(header.value ?? "");
    }
    const followRedirects = td.follow_redirects ?? true;
    const maxRedirects = td.max_redirects ?? 5;
    const timeout = spec.timeout;

    const options: AxiosRequestConfig = {
      method: spec.method,
      headers: axiosHeaders,
      timeout: timeout,
      transformResponse: (r: string) => r,
      maxRedirects: followRedirects ? maxRedirects : 0,
      // I6, the downgrade case. An `https://` URL answering 302 to `http://` is
      // followed by default and carries the Authorization header with it, and
      // nothing in the monitor's configuration looks wrong. `beforeRedirect` is
      // axios's hook into follow-redirects; throwing here aborts the request
      // rather than completing the hop.
      beforeRedirect: (options: { protocol?: string; href?: string }) => {
        const target = options.href ?? `${options.protocol ?? ""}//`;
        if (redirectWouldLeak(target, { secrets: bindings, typeData: td })) {
          throw new Error(plaintextSecretError("a redirect to this URL"));
        }
      },
      validateStatus: () => true,
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
      ...AxiosProxyConfig(
        proxy,
        { keepAlive: true, keepAliveMsecs: 30000, maxSockets: 50, maxFreeSockets: 10, timeout },
        tls,
      ),
    };

    // axios's HTTP/2 transport uses neither the agents nor follow-redirects, so
    // its TLS settings go in `http2Options` and a redirect comes back as the
    // response. `proxy: false` stops axios routing it to an environment proxy,
    // which `resolveApiProtocol` has already ruled out.
    if (protocol.httpVersion === 2) {
      options.httpVersion = 2;
      options.http2Options = tls;
      options.proxy = false;
    }

    if (!!body) {
      options.data = body;
    }
    let statusCode = 500;
    let latency = 0;
    let errorMessage = "";
    let resp = "";
    let responseHeaders: Record<string, unknown> = {};
    let timeoutError = false;
    const start = performance.now();
    try {
      let data = await axios(url, options);
      statusCode = data.status;
      resp = data.data;
      responseHeaders = (data.headers ?? {}) as Record<string, unknown>;
    } catch (err: unknown) {
      const error = err as {
        code?: string;
        message?: string;
        response?: { status?: number; data?: string };
      };
      errorMessage = error.message || "Unknown error";
      // Better timeout detection
      if (error.code === "ECONNABORTED" || (error.message && error.message.includes("timeout"))) {
        timeoutError = true;
        errorMessage = "Request timed out";
      }

      if (error.response?.status !== undefined) {
        statusCode = error.response.status;
      }
      if (error.response?.data !== undefined) {
        resp = error.response.data;
      } else {
        resp = error.message || "";
      }
    } finally {
      const end = performance.now();
      latency = Math.round(end - start);
      if (resp === undefined || resp === null) {
        resp = "";
      }
    }

    return { statusCode, latency, errorMessage, resp, headers: responseHeaders, timeoutError };
  }

  /**
   * KENER-77. The steps before the monitored request, each extracting values
   * for the ones after. A failing step ends the check there: the monitored
   * request is not sent without the values it was configured to carry.
   */
  private async runSteps(
    steps: ApiStep[],
    variables: Record<string, string>,
    known: ReadonlySet<string>,
  ): Promise<MonitoringResult | null> {
    for (let index = 0; index < steps.length; index++) {
      const step = steps[index];
      const label = `Step ${index + 1} (${step.name})`;
      const result = await this.send(
        {
          url: step.url,
          method: step.method,
          headers: step.headers,
          body: step.body,
          timeout: step.timeout || this.monitor.type_data.timeout || 10000,
        },
        variables,
        known,
      );
      if ("refusal" in result) {
        return { status: GC.DOWN, latency: 0, type: GC.ERROR, error_message: `${label}: ${result.refusal}` };
      }
      const fail = (message: string): MonitoringResult => ({
        status: GC.DOWN,
        latency: result.latency,
        type: result.timeoutError ? GC.TIMEOUT : GC.ERROR,
        error_message: `${label}: ${message}`,
      });
      if (result.timeoutError) return fail("request timed out");
      const family = Math.floor(result.statusCode / 100);
      if (family < 2 || family > 3) {
        return fail(result.errorMessage ? result.errorMessage : `answered with status ${result.statusCode}`);
      }
      for (const extraction of step.extract ?? []) {
        const value = extractValue(extraction, {
          status: result.statusCode,
          headers: result.headers,
          body: typeof result.resp === "string" ? result.resp : String(result.resp ?? ""),
        });
        if (!value.ok) {
          return fail(`could not extract {{${extraction.variable}}}: ${value.reason}`);
        }
        variables[extraction.variable] = value.value;
      }
    }
    return null;
  }

  async execute(): Promise<MonitoringResult> {
    // Malformed config (missing type_data) must record a result, not throw out
    // of the worker and leave a gap in the timeline.
    if (!this.monitor.type_data) {
      return {
        status: GC.DOWN,
        latency: 0,
        type: GC.ERROR,
        error_message: "API monitor is missing configuration",
      };
    }
    const td = this.monitor.type_data;
    const monitorEval = !!td.eval ? td.eval : DefaultAPIEval;

    // Saved config is validated, but the row can reach here from an import or an older version.
    const stepsError = stepsConfigError(td);
    if (stepsError) return { status: GC.DOWN, latency: 0, type: GC.ERROR, error_message: stepsError };

    const steps = Array.isArray(td.steps) ? td.steps : [];
    const known = definedVariables(steps);
    const variables: Record<string, string> = {};
    const stepFailure = await this.runSteps(steps, variables, known);
    if (stepFailure) return stepFailure;

    const sent = await this.send(
      { url: td.url, method: td.method, headers: td.headers, body: td.body, timeout: td.timeout || 10000 },
      variables,
      known,
    );
    if ("refusal" in sent) {
      return { status: GC.DOWN, latency: 0, type: GC.ERROR, error_message: sent.refusal };
    }
    const { statusCode, latency, resp, timeoutError } = sent;
    let errorMessage = sent.errorMessage;

    let evalResp: EvalResponse;
    try {
      evalResp = await RunMonitorEval(monitorEval, [statusCode, latency, resp]);
      evalResp.type = GC.REALTIME;
      if (evalResp.latency === undefined) {
        errorMessage += " | Eval 'latency' must be a number. Using measured latency instead";
        evalResp.latency = latency;
      }
    } catch (error: unknown) {
      errorMessage += ` | ${error instanceof Error ? error.message : String(error)}`;
      evalResp = { status: GC.DOWN, latency, type: GC.ERROR };
    }

    let toWrite: MonitoringResult = {
      status: GC.DOWN,
      latency: latency,
      type: GC.ERROR,
      error_message: errorMessage,
    };
    if (evalResp.status !== undefined && evalResp.status !== null) {
      toWrite.status = evalResp.status;
    }
    if (evalResp.latency !== undefined && evalResp.latency !== null) {
      toWrite.latency = evalResp.latency;
    }
    if (evalResp.type !== undefined && evalResp.type !== null) {
      toWrite.type = evalResp.type;
    }
    if (timeoutError) {
      toWrite.type = GC.TIMEOUT;
    }

    return toWrite;
  }
}

export default ApiCall;

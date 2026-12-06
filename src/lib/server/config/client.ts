import type { Live, LiveMonitor, LivePage } from "./plan.js";

/** What the reconciler needs from a Kener: the v4 API, one organisation per key. */
export interface ConfigClient {
  live(): Promise<Live>;
  createMonitor(body: Record<string, unknown>): Promise<void>;
  updateMonitor(tag: string, body: Record<string, unknown>): Promise<void>;
  deleteMonitor(tag: string): Promise<void>;
  createPage(body: Record<string, unknown>): Promise<void>;
  updatePage(path: string, body: Record<string, unknown>): Promise<void>;
  deletePage(path: string): Promise<void>;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** The API's own client: Bearer key, the v4 monitors and pages routes. The key is never logged. */
export class HttpConfigClient implements ConfigClient {
  private readonly base: string;

  constructor(
    url: string,
    private readonly apiKey: string,
    private readonly timeoutMs = 30_000,
  ) {
    this.base = url.replace(/\/+$/, "");
  }

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${this.base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new ApiError(0, `${method} ${path}: ${(error as Error).message}`);
    }
    const text = await response.text();
    let json: { error?: { message?: string } } | undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (!response.ok) {
      const detail = json?.error?.message ?? (text.slice(0, 200) || response.statusText);
      throw new ApiError(response.status, `${method} ${path}: ${response.status} ${detail}`);
    }
    if (json === undefined) throw new ApiError(response.status, `${method} ${path}: the answer is not JSON`);
    return json;
  }

  async live(): Promise<Live> {
    const monitors = (await this.call("GET", "/api/v4/monitors")) as { monitors: LiveMonitor[] };
    const pages = (await this.call("GET", "/api/v4/pages")) as { pages: LivePage[] };
    return { monitors: monitors.monitors, pages: pages.pages };
  }

  async createMonitor(body: Record<string, unknown>) {
    await this.call("POST", "/api/v4/monitors", body);
  }
  async updateMonitor(tag: string, body: Record<string, unknown>) {
    await this.call("PATCH", `/api/v4/monitors/${encodeURIComponent(tag)}`, body);
  }
  async deleteMonitor(tag: string) {
    await this.call("DELETE", `/api/v4/monitors/${encodeURIComponent(tag)}`);
  }
  async createPage(body: Record<string, unknown>) {
    await this.call("POST", "/api/v4/pages", body);
  }
  async updatePage(path: string, body: Record<string, unknown>) {
    await this.call("PATCH", `/api/v4/pages/${encodeURIComponent(path)}`, body);
  }
  async deletePage(path: string) {
    await this.call("DELETE", `/api/v4/pages/${encodeURIComponent(path)}`);
  }
}

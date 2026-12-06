import { runChecks } from "./check.js";
import { parseCheckBatch, DEFAULT_SUBREQUEST_BUDGET } from "./batch.js";

/**
 * The Durable Object behind one location hint (KENER-112).
 *
 * A `fetch()` made from inside it leaves from the area the object was placed in,
 * which is the only way a Worker can be pointed at a region. The entry Worker
 * names one object per hint, so each hint keeps a single long-lived home.
 *
 * It holds no state: a minute's checks arrive, run together and are answered.
 * Hibernation costs nothing and a lost object is recreated at the same hint.
 */
export class RegionProbe {
  private readonly budget: number;

  constructor(_state: unknown, env: { SUBREQUEST_BUDGET?: string }) {
    const configured = Number(env.SUBREQUEST_BUDGET);
    this.budget = Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_SUBREQUEST_BUDGET;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
    const checks = parseCheckBatch(await request.json().catch(() => null));
    if (!checks) return new Response("bad batch", { status: 400 });

    const outcomes = await runChecks(checks, {
      fetch: (url, init) => fetch(url, init),
      now: () => Date.now(),
      budget: { remaining: this.budget },
    });
    return Response.json(outcomes);
  }
}

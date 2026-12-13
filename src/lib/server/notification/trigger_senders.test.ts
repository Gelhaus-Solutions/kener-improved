import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import sendWebhook from "./webhook_notification.js";
import sendSlack from "./slack_notification.js";
import sendDiscord from "./discord_notification.js";
import { dispatchTrigger } from "./dispatchTrigger.js";
import { isPermanentTriggerFailure } from "../events/consumers/triggers.js";

// The trigger senders run the same address check as event webhooks, and never
// follow a redirect. A real loopback server stands in for an internal service:
// it is exactly what the check has to refuse.

const senders = {
  webhook: (url: string) => sendWebhook("{}", {}, url, "[]"),
  slack: (url: string) => sendSlack("{}", {}, url),
  discord: (url: string) => sendDiscord("{}", {}, url),
};

let server: Server;
let base: string;
const hits: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(req.url ?? "");
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "/internal" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("internal answer");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  hits.length = 0;
  delete process.env.KENER_ALLOW_PRIVATE_WEBHOOKS;
});

describe.each(Object.entries(senders))("%s trigger sender", (_name, send) => {
  it("refuses a loopback URL without sending anything", async () => {
    const result = await send(`${base}/hook`);

    expect(result.error).toBe("URL points at a private or loopback address");
    expect(result).toMatchObject({ refused: true });
    expect(result).not.toHaveProperty("data");
    expect(hits).toEqual([]);
  });

  it("refuses the cloud metadata address", async () => {
    const result = await send("http://169.254.169.254/latest/meta-data/");

    expect(result.error).toBe("URL points at a private or loopback address");
  });

  it("sends to an internal URL when private webhooks are allowed", async () => {
    process.env.KENER_ALLOW_PRIVATE_WEBHOOKS = "true";

    const result = await send(`${base}/hook`);

    expect(result).toMatchObject({ success: true, status: 200 });
    expect(hits).toEqual(["/hook"]);
  });

  it("reports a redirect as a failure instead of following it", async () => {
    process.env.KENER_ALLOW_PRIVATE_WEBHOOKS = "true";

    const result = await send(`${base}/redirect`);

    expect(result.error).toMatch(/failed with status 302/);
    expect(result).not.toHaveProperty("refused");
    expect(hits).toEqual(["/redirect"]);
  });
});

describe("a refused trigger on the bus", () => {
  const trigger = (trigger_type: string, url: string) => ({
    trigger_type,
    trigger_meta: JSON.stringify({ url, webhook_body: "{}", slack_body: "{}", discord_body: "{}", headers: [] }),
  });

  it.each(["webhook", "slack", "discord"])("goes straight to DEAD for %s, without the retries", async (type) => {
    const result = await dispatchTrigger(trigger(type, `${base}/hook`) as never, {});

    expect(result).toMatchObject({ ok: false, refused: true });
    expect(isPermanentTriggerFailure(result)).toBe(true);
    expect(hits).toEqual([]);
  });

  it("is not what an unsupported type is", async () => {
    const result = await dispatchTrigger(trigger("pager", `${base}/hook`) as never, {});

    expect(result).toMatchObject({ ok: false, unsupported: true, refused: false });
  });

  it("is retried like any other failure when the endpoint answers an error", async () => {
    process.env.KENER_ALLOW_PRIVATE_WEBHOOKS = "true";

    const result = await dispatchTrigger(trigger("webhook", `${base}/redirect`) as never, {});

    expect(result).toMatchObject({ ok: false, refused: false });
    expect(isPermanentTriggerFailure(result)).toBe(false);
  });
});

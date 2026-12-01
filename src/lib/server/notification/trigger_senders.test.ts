import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import sendWebhook from "./webhook_notification.js";
import sendSlack from "./slack_notification.js";
import sendDiscord from "./discord_notification.js";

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
    expect(hits).toEqual(["/redirect"]);
  });
});

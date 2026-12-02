import { describe, expect, it } from "vitest";
import { createLogger, parseLogFormat, parseLogLevel, type LogLevel, type LoggerOptions } from "./log.js";
import { runWithEventContext } from "./events/eventContext.js";

const NOW = new Date("2026-12-01T20:00:00.000Z");

function capture(options: LoggerOptions = {}) {
  const lines: Array<{ line: string; level: LogLevel }> = [];
  const write = (line: string, level: LogLevel) => lines.push({ line, level });
  return { lines, json: () => lines.map(({ line }) => JSON.parse(line)), write, now: () => NOW, ...options };
}

describe("createLogger", () => {
  it("writes one JSON object per line with time, level, message and context", () => {
    const out = capture();
    createLogger({}, { ...out, format: "json" }).info("pulled rows", { rows: 12 });

    expect(out.json()).toEqual([{ time: "2026-12-01T20:00:00.000Z", level: "info", msg: "pulled rows", rows: 12 }]);
  });

  it("drops lines below the level", () => {
    const out = capture();
    const log = createLogger({}, { ...out, format: "json", level: "warn" });
    log.debug("d");
    log.info("i");
    log.warn("w");
    log.error("e");

    expect(out.json().map((entry) => entry.level)).toEqual(["warn", "error"]);
  });

  it("redacts secret-looking keys at any depth", () => {
    const out = capture();
    createLogger({}, { ...out, format: "json" }).info("login", {
      password: "hunter2",
      headers: { authorization: "Bearer abc" },
      user: "ada",
    });

    expect(out.json()[0]).toMatchObject({
      password: "[redacted]",
      headers: { authorization: "[redacted]" },
      user: "ada",
    });
    expect(out.lines[0].line).not.toContain("hunter2");
    expect(out.lines[0].line).not.toContain("Bearer abc");
  });

  it("keeps an error's message, stack and cause", () => {
    const out = capture();
    const error = new Error("pull failed", { cause: new Error("ECONNREFUSED") });
    createLogger({}, { ...out, format: "json" }).error("standby", { error });

    const [entry] = out.json();
    expect(entry.error).toMatchObject({ name: "Error", message: "pull failed", cause: { message: "ECONNREFUSED" } });
    expect(entry.error.stack).toContain("pull failed");
  });

  it("adds the request id and org of the request it runs in", async () => {
    const out = capture();
    const log = createLogger({}, { ...out, format: "json" });
    await runWithEventContext({ actor_type: "system", correlation_id: "req-12345678", org_id: 7 }, async () => {
      log.info("inside");
    });
    log.info("outside");

    expect(out.json()[0]).toMatchObject({ request_id: "req-12345678", org_id: 7 });
    expect(out.json()[1]).not.toHaveProperty("request_id");
  });

  it("gives a child's context to every line, under the line's own", () => {
    const out = capture();
    const worker = createLogger({}, { ...out, format: "json" }).child({ job_id: "j1", monitor_tag: "api" });
    worker.info("checked", { monitor_tag: "web" });

    expect(out.json()[0]).toMatchObject({ job_id: "j1", monitor_tag: "web" });
  });

  it("writes warn and error at their level, so the writer can choose stderr", () => {
    const out = capture();
    const log = createLogger({}, { ...out, format: "json" });
    log.info("i");
    log.error("e");

    expect(out.lines.map(({ level }) => level)).toEqual(["info", "error"]);
  });

  it("prints a readable line with the stack below it in pretty format", () => {
    const out = capture();
    const error = new Error("boom");
    createLogger({}, { ...out, format: "pretty" }).warn("relay", { delivery_id: 4, error });

    const [first, ...rest] = out.lines[0].line.split("\n");
    expect(first).toMatch(/^2026-12-01T20:00:00\.000Z WARN  relay delivery_id=4 error=\{/);
    expect(rest.join("\n")).toContain("Error: boom");
  });

  it("never throws from a failing writer", () => {
    const log = createLogger(
      {},
      {
        format: "json",
        write: () => {
          throw new Error("stdout closed");
        },
      },
    );

    expect(() => log.error("still fine")).not.toThrow();
  });
});

describe("LOG_LEVEL and LOG_FORMAT", () => {
  it.each([
    [undefined, "info"],
    ["DEBUG", "debug"],
    [" warn ", "warn"],
    ["verbose", "info"],
  ])("reads LOG_LEVEL %j as %s", (value, expected) => {
    expect(parseLogLevel(value)).toBe(expected);
  });

  it.each([
    [undefined, "production", "json"],
    [undefined, "development", "pretty"],
    [undefined, undefined, "pretty"],
    ["pretty", "production", "pretty"],
    ["JSON", "development", "json"],
    ["xml", "production", "json"],
  ])("reads LOG_FORMAT %j with NODE_ENV %j as %s", (value, nodeEnv, expected) => {
    expect(parseLogFormat(value, nodeEnv)).toBe(expected);
  });
});

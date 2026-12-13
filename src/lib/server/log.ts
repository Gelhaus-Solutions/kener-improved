import { redact } from "./audit/redact.js";
import { getEventContext } from "./events/eventContext.js";
import { getOrgContext } from "./db/orgContext.js";

/**
 * I1s. Levelled, structured log lines with the request and org they belong to, and no secrets.
 *
 * LOG_LEVEL is debug, info (default), warn or error. LOG_FORMAT is json or pretty, and defaults to json when
 * NODE_ENV is production. Context is redacted with the audit log's list. Errors in context keep name, message,
 * stack and cause, which JSON.stringify would drop.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFormat = "json" | "pretty";
export type LogContext = Record<string, unknown>;

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LoggerOptions {
  level?: LogLevel;
  format?: LogFormat;
  write?: (line: string, level: LogLevel) => void;
  now?: () => Date;
}

export interface Logger {
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, context?: LogContext): void;
  /** A logger that adds `context` to every line, such as a worker's job_id and monitor_tag. */
  child(context: LogContext): Logger;
}

export function parseLogLevel(value: string | undefined): LogLevel {
  const level = value?.trim().toLowerCase();
  return level && level in RANK ? (level as LogLevel) : "info";
}

export function parseLogFormat(value: string | undefined, nodeEnv: string | undefined): LogFormat {
  const format = value?.trim().toLowerCase();
  if (format === "json" || format === "pretty") return format;
  return nodeEnv === "production" ? "json" : "pretty";
}

function serializeError(error: Error, depth = 0): LogContext {
  const out: LogContext = { name: error.name, message: error.message, stack: error.stack };
  if (error.cause !== undefined && depth < 3) {
    out.cause = error.cause instanceof Error ? serializeError(error.cause, depth + 1) : error.cause;
  }
  return out;
}

function ambientContext(): LogContext {
  const out: LogContext = {};
  const requestId = getEventContext()?.correlation_id;
  if (requestId) out.request_id = requestId;
  const orgId = getOrgContext()?.orgId;
  if (orgId !== undefined && orgId !== null) out.org_id = orgId;
  return out;
}

function prepare(context: LogContext): LogContext {
  const out: LogContext = {};
  for (const [key, value] of Object.entries(context)) {
    out[key] = value instanceof Error ? serializeError(value) : value;
  }
  return redact(out) as LogContext;
}

function prettyValue(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function format(entry: LogContext, as: LogFormat): string {
  if (as === "json") return JSON.stringify(entry);
  const { time, level, msg, ...rest } = entry;
  const stacks: string[] = [];
  const pairs = Object.entries(rest).map(([key, value]) => {
    const stack = (value as { stack?: unknown } | null)?.stack;
    if (typeof stack === "string") stacks.push(stack);
    return `${key}=${prettyValue(value)}`;
  });
  const head = [time, String(level).toUpperCase().padEnd(5), msg, ...pairs].join(" ");
  return [head, ...stacks].join("\n");
}

function defaultWrite(line: string, level: LogLevel): void {
  (RANK[level] >= RANK.warn ? process.stderr : process.stdout).write(`${line}\n`);
}

export function createLogger(base: LogContext = {}, options: LoggerOptions = {}): Logger {
  const emit = (level: LogLevel, message: string, context: LogContext = {}) => {
    // Read per line, so a dotenv loaded after this module was imported still applies
    const threshold = options.level ?? parseLogLevel(process.env.LOG_LEVEL);
    if (RANK[level] < RANK[threshold]) return;
    const as = options.format ?? parseLogFormat(process.env.LOG_FORMAT, process.env.NODE_ENV);
    const entry: LogContext = {
      time: (options.now?.() ?? new Date()).toISOString(),
      level,
      msg: message,
      ...ambientContext(),
      ...prepare({ ...base, ...context }),
    };
    try {
      (options.write ?? defaultWrite)(format(entry, as), level);
    } catch {
      // A log line must never take its caller down
    }
  };

  return {
    debug: (message, context) => emit("debug", message, context),
    info: (message, context) => emit("info", message, context),
    warn: (message, context) => emit("warn", message, context),
    error: (message, context) => emit("error", message, context),
    child: (context) => createLogger({ ...base, ...context }, options),
  };
}

export const log = createLogger();

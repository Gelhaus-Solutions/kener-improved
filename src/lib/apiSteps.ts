/**
 * KENER-77. A multi-step API check: requests that run before the monitored one,
 * each able to pull values out of its response for the requests after it.
 *
 *   login   POST /token         extract token from json `access_token`
 *   check   GET  /orders        header `Authorization: Bearer {{token}}`
 *
 * Shared by the check, the save-time validation and the monitor form, so it
 * touches nothing but its arguments.
 */

export const MAX_STEPS = 5;
export const MAX_EXTRACTIONS_PER_STEP = 10;
export const MAX_VALUE_LENGTH = 8192;
export const STEP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export const EXTRACT_SOURCES = ["json", "header", "regex", "status"] as const;

export type ExtractSource = (typeof EXTRACT_SOURCES)[number];

export interface StepExtraction {
  /** The name later requests use as `{{name}}`. */
  variable: string;
  from: ExtractSource;
  /** json: `data.items[0].id`. header: the header name. regex: a pattern, its first group or the whole match. */
  path?: string;
}

export interface ApiStep {
  name: string;
  method: string;
  url: string;
  headers?: Array<{ key: string; value: string }>;
  body?: string;
  timeout?: number;
  extract?: StepExtraction[];
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TEMPLATE_VARIABLE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** Every `{{name}}` a text mentions. */
export function referencedVariables(text: string | null | undefined): string[] {
  if (!text) return [];
  return [...text.matchAll(TEMPLATE_VARIABLE)].map((match) => match[1]);
}

/** The text of a request a step or the monitor makes, as far as variables are concerned. */
function requestTexts(request: {
  url?: string;
  body?: string;
  headers?: Array<{ key: string; value: string }>;
}): string[] {
  return [
    request.url ?? "",
    request.body ?? "",
    ...(request.headers ?? []).flatMap((h) => [h?.key ?? "", h?.value ?? ""]),
  ];
}

/** Every variable name the steps define. */
export function definedVariables(steps: ApiStep[] | undefined | null): Set<string> {
  const names = new Set<string>();
  for (const step of Array.isArray(steps) ? steps : []) {
    for (const extraction of Array.isArray(step?.extract) ? step.extract : []) {
      if (typeof extraction?.variable === "string") names.add(extraction.variable);
    }
  }
  return names;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Why a monitor's steps cannot be saved, or null. Absent steps are fine; the
 * check runs the monitored request alone then, as it always did.
 */
export function stepsConfigError(td: unknown): string | null {
  if (!isRecord(td) || td.steps === undefined || td.steps === null) return null;
  const steps = td.steps;
  if (!Array.isArray(steps)) return "steps must be a list";
  if (steps.length > MAX_STEPS) return `at most ${MAX_STEPS} steps`;

  const defined = new Set<string>();
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index];
    const label = `Step ${index + 1}`;
    if (!isRecord(step)) return `${label} must be an object`;
    if (typeof step.name !== "string" || step.name.trim() === "") return `${label} needs a name`;
    if (typeof step.url !== "string" || step.url.trim() === "") return `${label} needs a URL`;
    if (typeof step.method !== "string" || !(STEP_METHODS as readonly string[]).includes(step.method)) {
      return `${label} has an unknown method`;
    }
    if (
      step.timeout !== undefined &&
      (typeof step.timeout !== "number" || !(step.timeout >= 100 && step.timeout <= 120000))
    ) {
      return `${label} timeout must be between 100 and 120000 milliseconds`;
    }
    if (step.headers !== undefined && !Array.isArray(step.headers)) return `${label} headers must be a list`;
    if (step.body !== undefined && typeof step.body !== "string") return `${label} body must be text`;

    for (const name of requestTexts(step as unknown as ApiStep).flatMap(referencedVariables)) {
      if (!defined.has(name)) {
        return `${label} uses {{${name}}}, which no earlier step extracts`;
      }
    }

    const extract = step.extract ?? [];
    if (!Array.isArray(extract)) return `${label} extract must be a list`;
    if (extract.length > MAX_EXTRACTIONS_PER_STEP)
      return `${label} extracts at most ${MAX_EXTRACTIONS_PER_STEP} values`;
    for (const extraction of extract) {
      if (!isRecord(extraction)) return `${label} has an extraction that is not an object`;
      if (typeof extraction.variable !== "string" || !IDENTIFIER.test(extraction.variable)) {
        return `${label} has an extraction without a valid variable name (letters, digits and underscore)`;
      }
      if (defined.has(extraction.variable)) return `${label} extracts {{${extraction.variable}}} a second time`;
      if (!(EXTRACT_SOURCES as readonly string[]).includes(String(extraction.from))) {
        return `${label} extracts {{${extraction.variable}}} from an unknown source`;
      }
      if (extraction.from !== "status" && (typeof extraction.path !== "string" || extraction.path.trim() === "")) {
        return `${label} needs a path for {{${extraction.variable}}}`;
      }
      if (extraction.from === "regex") {
        try {
          new RegExp(extraction.path as string);
        } catch {
          return `${label} has an invalid pattern for {{${extraction.variable}}}`;
        }
      }
      if (extraction.from === "json" && parseJsonPath(extraction.path as string) === null) {
        return `${label} has an invalid JSON path for {{${extraction.variable}}}`;
      }
    }
    for (const extraction of extract as StepExtraction[]) defined.add(extraction.variable);
  }

  return null;
}

/**
 * `{{name}}` in a text, replaced by the extracted value. Only names the flow
 * defines are variables; any other `{{...}}` is the text it looks like, so a
 * body that already contains such a token keeps working.
 *
 * `literal` runs on the parts around the variables, which is where `$SECRET`
 * substitution belongs: a value taken from a response must never be expanded
 * into a secret.
 */
export function renderTemplate(
  text: string,
  variables: Record<string, string>,
  known: ReadonlySet<string>,
  literal: (part: string) => string = (part) => part,
): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(TEMPLATE_VARIABLE)) {
    const name = match[1];
    if (!known.has(name)) continue;
    out += literal(text.slice(last, match.index));
    out += variables[name] ?? "";
    last = match.index + match[0].length;
  }
  return out + literal(text.slice(last));
}

type PathPart = string | number;

/** `a.b[0].c` to its parts; null when the path is not one. */
export function parseJsonPath(path: string): PathPart[] | null {
  const parts: PathPart[] = [];
  const pattern = /\.?([A-Za-z_$][\w$-]*)|\[(\d+)\]|\["([^"]+)"\]/y;
  let index = 0;
  const text = path.trim().replace(/^\$\.?/, "");
  if (text === "") return null;
  while (index < text.length) {
    pattern.lastIndex = index;
    const match = pattern.exec(text);
    if (!match) return null;
    if (match[1] !== undefined) parts.push(match[1]);
    else if (match[2] !== undefined) parts.push(Number(match[2]));
    else parts.push(match[3]);
    index = pattern.lastIndex;
  }
  return parts;
}

export interface StepResponse {
  status: number;
  headers: Record<string, unknown>;
  body: string;
}

export type ExtractResult = { ok: true; value: string } | { ok: false; reason: string };

/** One value out of a response, as text. */
export function extractValue(extraction: StepExtraction, response: StepResponse): ExtractResult {
  const found = (value: unknown): ExtractResult => {
    if (value === undefined || value === null) return { ok: false, reason: "not found" };
    const text = typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value);
    if (text.length > MAX_VALUE_LENGTH) return { ok: false, reason: `longer than ${MAX_VALUE_LENGTH} characters` };
    return { ok: true, value: text };
  };

  switch (extraction.from) {
    case "status":
      return found(response.status);
    case "header": {
      const wanted = (extraction.path ?? "").toLowerCase();
      for (const [name, value] of Object.entries(response.headers ?? {})) {
        if (name.toLowerCase() === wanted) return found(Array.isArray(value) ? value[0] : value);
      }
      return { ok: false, reason: "header not found" };
    }
    case "regex": {
      let pattern: RegExp;
      try {
        pattern = new RegExp(extraction.path ?? "");
      } catch {
        return { ok: false, reason: "invalid pattern" };
      }
      const match = pattern.exec(response.body ?? "");
      if (!match) return { ok: false, reason: "pattern did not match" };
      return found(match[1] ?? match[0]);
    }
    case "json": {
      const parts = parseJsonPath(extraction.path ?? "");
      if (!parts) return { ok: false, reason: "invalid JSON path" };
      let node: unknown;
      try {
        node = JSON.parse(response.body ?? "");
      } catch {
        return { ok: false, reason: "response is not JSON" };
      }
      for (const part of parts) {
        if (typeof node !== "object" || node === null) return { ok: false, reason: "path not found" };
        node = (node as Record<string | number, unknown>)[part];
      }
      return found(node);
    }
    default:
      return { ok: false, reason: "unknown source" };
  }
}

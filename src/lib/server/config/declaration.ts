/// <reference path="./js-yaml.d.ts" />
import { load } from "js-yaml";

/**
 * The declaration file (KENER-97): the monitors, groups and pages of one organisation.
 *
 * Fields carry the names Kener's own API uses (`POST /api/v4/monitors`, `POST /api/v4/pages`), so a
 * declaration is what the API would be sent. A field the file leaves out is left alone on the live
 * resource; `null` clears it.
 *
 * A group is a monitor of type GROUP, listed apart so the file reads as the dashboard does. Its
 * `type_data.monitors` names the members and their weights.
 */

export const MONITOR_FIELDS = [
  "name",
  "description",
  "image",
  "cron",
  "default_status",
  "status",
  "category_name",
  "monitor_type",
  "type_data",
  "include_degraded_in_downtime",
  "is_hidden",
  "confirmation_threshold",
  "monitor_settings_json",
  "external_url",
] as const;

export const PAGE_FIELDS = [
  "page_title",
  "page_header",
  "page_subheader",
  "page_logo",
  "page_settings",
  "monitors",
] as const;

export const HOME_PAGE_TOKEN = "~home";
export const GROUP_TYPE = "GROUP";

const TAG = /^[a-z0-9]$|^[a-z0-9][a-z0-9_-]*[a-z0-9]$/;
const PAGE_PATH = /^[a-z0-9_-]+$/;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type MonitorDecl = { tag: string } & Partial<Record<(typeof MONITOR_FIELDS)[number], Json>>;
export type PageDecl = { page_path: string } & Partial<Record<(typeof PAGE_FIELDS)[number], Json>>;

export interface Declaration {
  monitors: MonitorDecl[];
  groups: MonitorDecl[];
  pages: PageDecl[];
}

export class DeclarationError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("\n"));
    this.name = "DeclarationError";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function unknownKeys(entry: Record<string, unknown>, allowed: readonly string[], at: string, problems: string[]) {
  for (const key of Object.keys(entry)) {
    if (!allowed.includes(key)) problems.push(`${at}: unknown field '${key}'`);
  }
}

function parseMonitors(
  list: unknown,
  section: "monitors" | "groups",
  problems: string[],
  seen: Set<string>,
): MonitorDecl[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) {
    problems.push(`${section}: must be a list`);
    return [];
  }
  const out: MonitorDecl[] = [];
  list.forEach((entry, i) => {
    const at = `${section}[${i}]`;
    if (!isObject(entry)) return void problems.push(`${at}: must be a mapping`);
    unknownKeys(entry, ["tag", ...MONITOR_FIELDS], at, problems);
    const tag = entry.tag;
    if (typeof tag !== "string" || !TAG.test(tag)) {
      return void problems.push(
        `${at}: tag must be lowercase letters, digits, '-' or '_', starting and ending with a letter or digit`,
      );
    }
    if (seen.has(tag)) return void problems.push(`${at}: tag '${tag}' is declared twice`);
    seen.add(tag);
    const here = `${section} '${tag}'`;
    if (typeof entry.name !== "string" || entry.name.trim() === "") problems.push(`${here}: name is required`);
    if (entry.type_data !== undefined && entry.type_data !== null && !isObject(entry.type_data)) {
      problems.push(`${here}: type_data must be a mapping`);
    }
    if (section === "groups") {
      if (entry.monitor_type !== undefined && entry.monitor_type !== GROUP_TYPE) {
        problems.push(`${here}: a group's monitor_type is ${GROUP_TYPE}`);
      }
      const members = isObject(entry.type_data) ? entry.type_data.monitors : undefined;
      if (!Array.isArray(members) || members.length === 0) {
        problems.push(`${here}: type_data.monitors must list the members`);
      } else {
        for (const m of members) {
          if (!isObject(m) || typeof m.tag !== "string" || typeof m.weight !== "number") {
            problems.push(`${here}: each member needs a tag and a numeric weight`);
            break;
          }
        }
      }
    } else if (entry.monitor_type === GROUP_TYPE) {
      problems.push(`${here}: a GROUP monitor goes under groups`);
    }
    out.push({ ...(entry as MonitorDecl), ...(section === "groups" ? { monitor_type: GROUP_TYPE } : {}) });
  });
  return out;
}

function parsePages(list: unknown, problems: string[]): PageDecl[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) {
    problems.push("pages: must be a list");
    return [];
  }
  const seen = new Set<string>();
  const out: PageDecl[] = [];
  list.forEach((entry, i) => {
    const at = `pages[${i}]`;
    if (!isObject(entry)) return void problems.push(`${at}: must be a mapping`);
    unknownKeys(entry, ["page_path", ...PAGE_FIELDS], at, problems);
    const path = entry.page_path;
    if (typeof path !== "string" || !(path === HOME_PAGE_TOKEN || PAGE_PATH.test(path))) {
      return void problems.push(
        `${at}: page_path must be lowercase letters, digits, '-' or '_', or '${HOME_PAGE_TOKEN}'`,
      );
    }
    if (seen.has(path)) return void problems.push(`${at}: page '${path}' is declared twice`);
    seen.add(path);
    const here = `page '${path}'`;
    for (const field of ["page_title", "page_header"] as const) {
      if (typeof entry[field] !== "string" || (entry[field] as string).trim() === "") {
        problems.push(`${here}: ${field} is required`);
      }
    }
    if (entry.monitors !== undefined) {
      const m = entry.monitors;
      if (!Array.isArray(m) || m.some((t) => typeof t !== "string"))
        problems.push(`${here}: monitors must be a list of tags`);
      else if (new Set(m).size !== m.length) problems.push(`${here}: monitors lists a tag twice`);
    }
    if (entry.page_settings !== undefined && entry.page_settings !== null && !isObject(entry.page_settings)) {
      problems.push(`${here}: page_settings must be a mapping`);
    }
    out.push(entry as PageDecl);
  });
  return out;
}

/** Parses and checks a declaration (YAML or JSON text). Throws a DeclarationError listing every problem. */
export function parseDeclaration(text: string): Declaration {
  let doc: unknown;
  try {
    doc = load(text);
  } catch (error) {
    throw new DeclarationError([`not valid YAML or JSON: ${(error as Error).message.split("\n")[0]}`]);
  }
  const problems: string[] = [];
  if (!isObject(doc)) throw new DeclarationError(["the file must be a mapping with monitors, groups and pages"]);
  unknownKeys(doc, ["version", "monitors", "groups", "pages"], "file", problems);
  if (doc.version !== undefined && doc.version !== 1) problems.push("version: only 1 is known");

  const seen = new Set<string>();
  const monitors = parseMonitors(doc.monitors, "monitors", problems, seen);
  const groups = parseMonitors(doc.groups, "groups", problems, seen);
  const pages = parsePages(doc.pages, problems);

  if (problems.length === 0) {
    // Names a member or page monitor that exists nowhere is checked against the live side in the plan.
    for (const g of groups) {
      const members = ((g.type_data as { monitors: { tag: string }[] }).monitors ?? []).map((m) => m.tag);
      if (members.includes(g.tag)) problems.push(`group '${g.tag}': cannot contain itself`);
    }
  }
  if (problems.length > 0) throw new DeclarationError(problems);
  return { monitors, groups, pages };
}

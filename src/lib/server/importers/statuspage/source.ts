import { readFile } from "node:fs/promises";
import { ImportInputError, normaliseStatuspage } from "./normalise.js";
import type { ReportNote, StatuspageData } from "./types.js";

const API_BASE = "https://api.statuspage.io/v1";
const PER_PAGE = 100;
/** A page of 100 rows, so this reads ten thousand incidents before giving up. */
const MAX_PAGES = 100;
const TIMEOUT_MS = 30_000;

export type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export async function readExportFile(path: string): Promise<{ data: StatuspageData; notes: ReportNote[] }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new ImportInputError(`Cannot read ${path}: ${(error as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ImportInputError(`${path} is not valid JSON`);
  }
  return normaliseStatuspage(json);
}

/**
 * Reads a page's data from the Statuspage API into the same document an export
 * file holds, so `--save` can keep it and a later run needs no token.
 *
 * Subscribers are not fetched: they are not imported, and asking Statuspage for
 * other people's addresses just to count them is more than this needs.
 */
export async function fetchStatuspage(
  apiKey: string,
  pageId: string,
  fetcher: FetchLike = fetch as unknown as FetchLike,
): Promise<Record<string, unknown>> {
  if (!/^[A-Za-z0-9]+$/.test(pageId)) throw new ImportInputError("The page id may only hold letters and digits");

  const get = async (path: string, query = ""): Promise<unknown> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetcher(`${API_BASE}/pages/${pageId}${path}${query}`, {
        headers: { Authorization: `OAuth ${apiKey}`, Accept: "application/json" },
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        throw new ImportInputError(`Statuspage refused the API key (${response.status})`);
      }
      if (!response.ok) throw new ImportInputError(`Statuspage answered ${response.status} for ${path || "/"}`);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  };

  const all = async (path: string): Promise<unknown[]> => {
    const rows: unknown[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await get(path, `?page=${page}&per_page=${PER_PAGE}`);
      if (!Array.isArray(batch))
        throw new ImportInputError(`Statuspage answered something other than a list for ${path}`);
      rows.push(...batch);
      if (batch.length < PER_PAGE) return rows;
    }
    throw new ImportInputError(`${path} has more than ${MAX_PAGES * PER_PAGE} rows; export it to a file in parts`);
  };

  const [page, components, groups, incidents, maintenances] = await Promise.all([
    get(""),
    all("/components"),
    all("/component-groups"),
    all("/incidents"),
    all("/incidents/scheduled"),
  ]);
  return {
    page,
    components,
    component_groups: groups,
    incidents,
    scheduled_maintenances: maintenances,
  };
}

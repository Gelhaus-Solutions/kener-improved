import type { ParsedUpstreamIncident, UpstreamProviderKind } from "../types/upstream.js";
import { parseGoogleCloudIncidents } from "./googleCloud.js";
import { parseStatuspageIncidents, statuspageIncidentsUrl } from "./statuspage.js";

/** KENER-73 (B8). Which URL a provider's feed is fetched from, and how its body is read. */

export function feedFetchUrl(kind: UpstreamProviderKind, feedUrl: string): string {
  if (kind === "STATUSPAGE") return statuspageIncidentsUrl(feedUrl);
  return new URL(feedUrl.trim()).toString();
}

export function parseFeed(kind: UpstreamProviderKind, body: unknown): ParsedUpstreamIncident[] {
  return kind === "GOOGLE_CLOUD" ? parseGoogleCloudIncidents(body) : parseStatuspageIncidents(body);
}

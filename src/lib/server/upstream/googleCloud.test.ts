import { describe, expect, it } from "vitest";
import { parseGoogleCloudIncidents } from "./googleCloud";
import { feedFetchUrl, parseFeed } from "./feeds";

const closed = {
  id: "Xs2X",
  begin: "2026-10-20T06:00:00+00:00",
  created: "2026-10-20T08:35:37+00:00",
  end: "2026-10-20T12:08:00+00:00",
  external_desc: "Multiple services were experiencing issues in europe-west2.",
  most_recent_update: { status: "AVAILABLE" },
  severity: "medium",
  uri: "incidents/Xs2X",
};
const open = {
  id: "Ab12",
  begin: "2026-12-02T00:10:00+00:00",
  end: null,
  external_desc: "Cloud Storage elevated latency",
  most_recent_update: { status: "SERVICE_DISRUPTION" },
  severity: "high",
  uri: "incidents/Ab12",
};

describe("parseGoogleCloudIncidents", () => {
  it("reads the feed onto the Statuspage impact scale", () => {
    expect(parseGoogleCloudIncidents([open, closed])).toEqual([
      {
        external_id: "Ab12",
        name: "Cloud Storage elevated latency",
        status: "service_disruption",
        impact: "critical",
        shortlink: "https://status.cloud.google.com/incidents/Ab12",
        started_at: Date.UTC(2026, 11, 2, 0, 10) / 1000,
        resolved_at: null,
      },
      {
        external_id: "Xs2X",
        name: "Multiple services were experiencing issues in europe-west2.",
        status: "resolved",
        impact: "major",
        shortlink: "https://status.cloud.google.com/incidents/Xs2X",
        started_at: Date.UTC(2026, 9, 20, 6) / 1000,
        resolved_at: Date.UTC(2026, 9, 20, 12, 8) / 1000,
      },
    ]);
  });

  it("skips entries without an id, a description or a start, and refuses a body that is not a list", () => {
    expect(parseGoogleCloudIncidents([{ ...open, id: "" }, { ...open, external_desc: " " }, { id: "x" }])).toEqual([]);
    expect(parseGoogleCloudIncidents([{ ...open, severity: "unknown" }])[0].impact).toBe("none");
    expect(() => parseGoogleCloudIncidents({ incidents: [] })).toThrow();
  });
});

describe("feeds", () => {
  it("fetches a Google Cloud feed as given and dispatches the parser by kind", () => {
    expect(feedFetchUrl("GOOGLE_CLOUD", " https://status.cloud.google.com/incidents.json ")).toBe(
      "https://status.cloud.google.com/incidents.json",
    );
    expect(feedFetchUrl("STATUSPAGE", "https://www.githubstatus.com")).toBe(
      "https://www.githubstatus.com/api/v2/incidents.json",
    );
    expect(parseFeed("GOOGLE_CLOUD", [open])).toHaveLength(1);
    expect(() => parseFeed("STATUSPAGE", [open])).toThrow();
  });
});

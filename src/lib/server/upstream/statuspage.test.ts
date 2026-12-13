import { describe, expect, it } from "vitest";
import { parseStatuspageIncidents, statuspageIncidentsUrl } from "./statuspage";

describe("statuspageIncidentsUrl", () => {
  it("adds the incidents path to a page URL and keeps a JSON URL as given", () => {
    expect(statuspageIncidentsUrl("https://www.githubstatus.com")).toBe(
      "https://www.githubstatus.com/api/v2/incidents.json",
    );
    expect(statuspageIncidentsUrl(" https://status.example.com/ ")).toBe(
      "https://status.example.com/api/v2/incidents.json",
    );
    expect(statuspageIncidentsUrl("https://status.example.com/api/v2/summary.json")).toBe(
      "https://status.example.com/api/v2/summary.json",
    );
    expect(() => statuspageIncidentsUrl("status.example.com")).toThrow();
  });
});

describe("parseStatuspageIncidents", () => {
  it("reads open and resolved incidents in UTC seconds", () => {
    const incidents = parseStatuspageIncidents({
      page: { id: "p1" },
      incidents: [
        {
          id: "inc1",
          name: "Elevated API errors",
          status: "identified",
          impact: "major",
          shortlink: "https://stspg.io/abc",
          created_at: "2026-12-01T10:00:05.000Z",
          started_at: "2026-12-01T10:00:00.000Z",
          resolved_at: null,
        },
        {
          id: "inc0",
          name: "Delayed webhooks",
          status: "resolved",
          impact: "minor",
          shortlink: "javascript:alert(1)",
          started_at: "2026-11-30T08:00:00Z",
          resolved_at: "2026-11-30T09:30:00Z",
        },
      ],
    });
    expect(incidents).toEqual([
      {
        external_id: "inc1",
        name: "Elevated API errors",
        status: "identified",
        impact: "major",
        shortlink: "https://stspg.io/abc",
        started_at: Date.UTC(2026, 11, 1, 10) / 1000,
        resolved_at: null,
      },
      {
        external_id: "inc0",
        name: "Delayed webhooks",
        status: "resolved",
        impact: "minor",
        shortlink: null,
        started_at: Date.UTC(2026, 10, 30, 8) / 1000,
        resolved_at: Date.UTC(2026, 10, 30, 9, 30) / 1000,
      },
    ]);
  });

  it("falls back to created_at for the start and updated_at for a resolution with no time", () => {
    const [incident] = parseStatuspageIncidents({
      incidents: [
        {
          id: 7,
          name: "Outage",
          status: "postmortem",
          created_at: "2026-11-01T00:00:00Z",
          updated_at: "2026-11-01T02:00:00Z",
        },
      ],
    });
    expect(incident).toMatchObject({
      external_id: "7",
      impact: "none",
      started_at: Date.UTC(2026, 10, 1) / 1000,
      resolved_at: Date.UTC(2026, 10, 1, 2) / 1000,
    });
  });

  it("skips entries without an id, a name or a start, and refuses a body without incidents", () => {
    expect(
      parseStatuspageIncidents({
        incidents: [null, "x", { name: "No id", started_at: "2026-11-01T00:00:00Z" }, { id: "a", name: "No start" }],
      }),
    ).toEqual([]);
    expect(() => parseStatuspageIncidents({ status: { indicator: "none" } })).toThrow();
    expect(() => parseStatuspageIncidents(null)).toThrow();
  });
});

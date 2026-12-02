import { describe, expect, it } from "vitest";
import { render } from "vitest-browser-svelte";
import { page as browserPage } from "vitest/browser";
import StatusBarCalendar from "./StatusBarCalendar.svelte";
import type { TimestampStatusCount } from "$lib/server/types/db";

// The browser context is pinned to UTC (see vite.config.ts), so the timezone store
// (which defaults to browser TZ) is deterministic; noon UTC keeps fixtures safe too.
const NOON_UTC = 1768478400; // 2026-01-15T12:00:00Z

const day = (overrides: Partial<TimestampStatusCount>): TimestampStatusCount => ({
  ts: NOON_UTC,
  countOfUp: 0,
  countOfDown: 0,
  countOfDegraded: 0,
  countOfMaintenance: 0,
  avgLatency: 0,
  maxLatency: 0,
  minLatency: 0,
  ...overrides,
});

const canvasOf = (container: HTMLElement) => browserPage.elementLocator(container.querySelector("canvas")!);

describe("StatusBarCalendar", () => {
  it("gives screen readers one labelled entry per day and hides the canvas", async () => {
    const data = [
      day({ countOfUp: 100, avgLatency: 120 }),
      day({ countOfDown: 90, countOfUp: 10, avgLatency: 250 }),
      day({}),
    ];
    const screen = await render(StatusBarCalendar, { data, monitorTag: "test-monitor", disableClick: true });

    const list = screen.getByRole("list", { name: "Daily status" });
    await expect.element(list).toBeInTheDocument();
    const items = list
      .getByRole("listitem")
      .elements()
      .map((el) => el.textContent?.trim());
    expect(items).toEqual([
      "2026-01-15: All Systems Operational, average latency 120ms",
      "2026-01-15: Major System Outage, average latency 250ms",
      "2026-01-15: No Status Available",
    ]);
    expect(screen.container.querySelector("canvas")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("shows status summary, date, and latency in the tooltip of the hovered day", async () => {
    // Three bars: hovering the canvas center lands on the middle bar (index 1),
    // which is 90% down => "Major System Outage" (>= 75% threshold).
    const data = [
      day({ countOfUp: 100 }),
      day({ countOfDown: 90, countOfUp: 10, avgLatency: 250 }),
      day({ countOfUp: 90, countOfDegraded: 10 }),
    ];
    const screen = await render(StatusBarCalendar, { data, monitorTag: "test-monitor", disableClick: true });

    await canvasOf(screen.container).hover();

    const tooltip = screen.getByRole("tooltip");
    await expect.element(tooltip.getByText("Major System Outage")).toBeInTheDocument();
    // page.data.dateAndTimeFormat.dateOnly is mocked as "yyyy-MM-dd" in vitest-setup-client.ts
    await expect.element(tooltip).toHaveTextContent("2026-01-15");
    await expect.element(tooltip.getByText("250ms")).toBeInTheDocument();
  });

  it("reports a partial outage when downtime is below the 75% threshold", async () => {
    const data = [day({ countOfUp: 100 }), day({ countOfDown: 20, countOfUp: 80 }), day({ countOfUp: 100 })];
    const screen = await render(StatusBarCalendar, { data, monitorTag: "test-monitor", disableClick: true });

    await canvasOf(screen.container).hover();

    await expect.element(screen.getByRole("tooltip").getByText("Partial System Outage")).toBeInTheDocument();
  });
});

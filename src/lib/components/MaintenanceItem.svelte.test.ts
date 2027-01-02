<<<<<<< HEAD
import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { timezone } from "$lib/stores/timezone";
import type { MaintenanceEventsMonitorList } from "$lib/server/types/db";

vi.mock("$app/state", () => ({
  page: { route: { id: "/(kener)/maintenances" }, data: { dateAndTimeFormat: { datePlusTime: "PPpp" } } },
}));

const MaintenanceItem = (await import("./MaintenanceItem.svelte")).default;

// 2026-01-15T14:00:00Z to 2026-01-15T16:30:00Z. Winter, so Berlin is +1.
const maintenance = {
  id: 1,
  maintenance_id: 1,
  title: "Database upgrade",
  description: "",
  start_date_time: 1768485600,
  end_date_time: 1768494600,
  status: "SCHEDULED",
  is_global: "NO",
  monitors: [],
} as unknown as MaintenanceEventsMonitorList;

/**
 * D5. The page renders in the viewer's zone and a notification mail renders in
 * UTC. Unless the page says which zone it is showing, the two read as two
 * different times for one instant, which is the bug this closes.
 */
describe("MaintenanceItem timezone labelling", () => {
  timezone.init();

  it("names the zone beside the start and end times", async () => {
    timezone.setTimezone("Europe/Berlin");
    const screen = await render(MaintenanceItem, { maintenance });

    // 14:00Z is 15:00 in Berlin in January, and the label has to say so.
    await expect.element(screen.getByText(/3:00:00 PM/)).toBeInTheDocument();
    // BOTH ends, not just one: asserting "at least one" passes with the start
    // label deleted, which a mutation proved.
    expect(screen.getByText("GMT+1").elements()).toHaveLength(2);
  });

  it("changes the label with the viewer's chosen zone", async () => {
    timezone.setTimezone("UTC");
    const screen = await render(MaintenanceItem, { maintenance });

    await expect.element(screen.getByText(/2:00:00 PM/)).toBeInTheDocument();
    expect(screen.getByText("UTC").elements()).toHaveLength(2);
=======
import { describe, expect, it } from "vitest";
import { render } from "vitest-browser-svelte";
import type { MaintenanceEventsMonitorList } from "$lib/server/types/db";
import MaintenanceItem from "./MaintenanceItem.svelte";

const update = (id: number, message: string) => ({
  id,
  event_id: 9,
  message,
  posted_at: 1768478400 + id,
  created_at: "",
  updated_at: "",
});

const maintenance = (updates: MaintenanceEventsMonitorList["updates"]): MaintenanceEventsMonitorList => ({
  id: 9,
  title: "Database upgrade",
  status: "ONGOING",
  description: null,
  start_date_time: 1768478400,
  end_date_time: 1768482000,
  is_global: "YES",
  monitors: [],
  updates,
  created_at: "",
  updated_at: "",
});
const TWO = [update(2, "Still **working**"), update(1, "Started late")];

describe("MaintenanceItem", () => {
  it("shows no updates block for an event without updates", async () => {
    const screen = await render(MaintenanceItem, { maintenance: maintenance([]) });

    await expect.element(screen.getByText("Database upgrade")).toBeInTheDocument();
    await expect.element(screen.getByText(/Updates/)).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Updates" })).not.toBeInTheDocument();
  });

  it("shows the count and the rendered updates in the given order", async () => {
    const screen = await render(MaintenanceItem, { maintenance: maintenance(TWO) });

    await expect.element(screen.getByText("2 Updates")).toBeInTheDocument();
    await expect.element(screen.getByText("working")).toBeInTheDocument();
    expect(screen.getByText("working").element().tagName).toBe("STRONG");
    expect(screen.container.textContent).toMatch(/Still working[\s\S]*Started late/);
  });

  it("hides and shows the updates with the button", async () => {
    const screen = await render(MaintenanceItem, { maintenance: maintenance(TWO) });
    const button = screen.getByRole("button", { name: "Updates" });
    await expect.element(button).toHaveAttribute("aria-expanded", "true");

    await button.click();
    await expect.element(button).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("Started late")).not.toBeInTheDocument();

    await button.click();
    await expect.element(screen.getByText("Started late")).toBeInTheDocument();
  });

  it("shows only the count with showUpdates={false}", async () => {
    const screen = await render(MaintenanceItem, { maintenance: maintenance(TWO), showUpdates: false });

    await expect.element(screen.getByText("2 Updates")).toBeInTheDocument();
    await expect.element(screen.getByText("Started late")).not.toBeInTheDocument();
  });

  it("shows neither the count nor the updates with showSummary={false}", async () => {
    const screen = await render(MaintenanceItem, { maintenance: maintenance(TWO), showSummary: false });

    await expect.element(screen.getByText("Database upgrade")).toBeInTheDocument();
    await expect.element(screen.getByText("2 Updates")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Started late")).not.toBeInTheDocument();
  });

  it("removes a script from an update", async () => {
    const screen = await render(MaintenanceItem, {
      maintenance: maintenance([update(1, 'Before <img src="x" onerror="window.hacked = true"> after')]),
    });

    await expect.element(screen.getByText(/Before/)).toBeInTheDocument();
    expect(screen.container.innerHTML).not.toContain("onerror");
    expect("hacked" in window).toBe(false);
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
  });
});

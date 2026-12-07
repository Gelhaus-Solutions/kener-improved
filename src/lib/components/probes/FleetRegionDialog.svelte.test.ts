import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import FleetRegionDialog from "./FleetRegionDialog.svelte";

vi.mock("svelte-sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

async function open() {
  const props = {
    hints: ["wnam", "enam", "sam"],
    addedHints: ["wnam"],
    regions: [{ id: 0, label: "Merged verdict" }],
    call: vi.fn(async () => ({ id: 7, token: null })),
    onCreated: vi.fn(async () => {}),
  };
  const screen = await render(FleetRegionDialog, props);
  screen.component.show();
  await expect.element(screen.getByRole("dialog")).toBeInTheDocument();
  return { screen, props };
}

describe("FleetRegionDialog", () => {
  it("starts on the first location not yet added, in a new region", async () => {
    const { screen } = await open();

    await expect.element(screen.getByRole("radio", { name: /Eastern North America enam/ })).toBeChecked();
    await expect.element(screen.getByRole("radio", { name: /wnam · added/ })).not.toBeChecked();
    await expect.element(screen.getByLabelText("Name", { exact: true })).toHaveValue("Fleet Eastern North America");
    await expect.element(screen.getByLabelText("Region name")).toHaveValue("");
    await expect.element(screen.getByRole("button", { name: "Add fleet region" })).toBeDisabled();
  });

  it("sends the location, the new region and a name that followed the pick", async () => {
    const { screen, props } = await open();

    await screen.getByRole("radio", { name: /South America sam/ }).click();
    await screen.getByLabelText("Region name").fill("Sao Paulo");
    await screen.getByLabelText("Region code").fill("sa-east");
    await screen.getByRole("button", { name: "Add fleet region" }).click();

    await vi.waitFor(() => expect(props.onCreated).toHaveBeenCalled());
    expect(props.call).toHaveBeenCalledWith("createProbeAgent", {
      name: "Fleet South America",
      weight: 1,
      fleet_hint: "sam",
      new_region: { code: "sa-east", name: "Sao Paulo" },
    });
  });

  it("keeps a name that was typed when the location changes", async () => {
    const { screen } = await open();

    await screen.getByLabelText("Name", { exact: true }).fill("Edge");
    await screen.getByRole("radio", { name: /South America sam/ }).click();

    await expect.element(screen.getByLabelText("Name", { exact: true })).toHaveValue("Edge");
  });
});

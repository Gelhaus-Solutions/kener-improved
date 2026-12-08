import { describe, expect, it } from "vitest";
import { render } from "vitest-browser-svelte";
import RolePageLimit from "./RolePageLimit.svelte";

const pages = [
  { id: 1, page_path: "payments", page_title: "Payments" },
  { id: 2, page_path: "platform", page_title: "Platform" },
];
const EMPTY = "Pick at least one page.";
const KEYS = "API keys this role creates are not limited to pages.";

describe("RolePageLimit", () => {
  it("lists the pages only once the role is limited", async () => {
    const screen = await render(RolePageLimit, { pages, restricted: false, selected: [] });
    expect(screen.getByRole("checkbox").elements()).toHaveLength(0);

    await screen.getByText("Only these pages").click();

    await expect.element(screen.getByRole("radio", { name: "Only these pages" })).toBeChecked();
    expect(screen.getByRole("checkbox").elements()).toHaveLength(2);
    await expect.element(screen.getByText(EMPTY)).toBeVisible();
  });

  it("ticks a page from its row", async () => {
    const screen = await render(RolePageLimit, { pages, restricted: true, selected: [] });

    await screen.getByText("/platform").click();

    await expect.element(screen.getByRole("checkbox", { name: /Platform/ })).toBeChecked();
    await expect.element(screen.getByRole("checkbox", { name: /Payments/ })).not.toBeChecked();
    await expect.element(screen.getByText(EMPTY)).not.toBeInTheDocument();
  });

  it("offers no choice on a built-in role", async () => {
    const screen = await render(RolePageLimit, { pages, restricted: false, selected: [], builtIn: true });

    await expect.element(screen.getByText("All pages")).toBeVisible();
    expect(screen.getByRole("radio").elements()).toHaveLength(0);
  });

  it("says a limit with no page left is not all pages, to someone who cannot change it", async () => {
    const screen = await render(RolePageLimit, { pages, restricted: true, selected: [], disabled: true });

    await expect.element(screen.getByText("None left")).toBeVisible();
    await expect.element(screen.getByRole("radio", { name: "Only these pages" })).toBeChecked();
    await expect.element(screen.getByRole("checkbox", { name: /Payments/ })).toBeDisabled();
  });

  it("warns when a limited role can create API keys", async () => {
    const screen = await render(RolePageLimit, { pages, restricted: true, selected: [1], createsApiKeys: true });
    await expect.element(screen.getByText(KEYS)).toBeVisible();

    await screen.getByText("All pages").click();

    await expect.element(screen.getByText(KEYS)).not.toBeInTheDocument();
  });
});

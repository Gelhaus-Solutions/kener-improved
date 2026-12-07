import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import ProbesPage from "../../../routes/(manage)/manage/app/probes/+page.svelte";

vi.mock("svelte-sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("$lib/client/fleetLive.svelte.js", () => ({
  fleetLive: { reportedAt: {}, reset() {}, connect() {}, disconnect() {} },
}));

const fleet = {
  configured: true,
  url: "https://fleet.example.workers.dev",
  secret_hint: "9f2c",
  location_hints: ["weur"],
};

describe("probes page", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows why a test failed, which the action answers with a 200 and an error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const { action } = JSON.parse(String(init.body));
        const body = action === "testProbeFleet" ? { ok: false, error: "the fleet answered 401" } : { fleet };
        return { ok: true, json: async () => body };
      }),
    );
    const screen = await render(ProbesPage);

    await screen.getByRole("button", { name: "Test connection" }).click();

    await expect.element(screen.getByRole("status")).toHaveTextContent("The fleet answered 401");
  });
});

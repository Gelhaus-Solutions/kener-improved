import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import FleetCard from "./FleetCard.svelte";

vi.mock("svelte-sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const KEY = "x".repeat(16);
const saved = { configured: true, url: "https://fleet.example.workers.dev", secret_hint: "9f2c" };
const none = { configured: false, url: null, secret_hint: null };

const region = {
  name: "Fleet Western Europe",
  transport: "FLEET",
  status: "ACTIVE",
  connection_state: "CONNECTED",
  capabilities: ["API"],
  last_seen_at: 1000,
};

function props(overrides: Record<string, unknown> = {}) {
  return {
    fleet: saved,
    agents: [region],
    call: vi.fn(async (action: string) => (action === "testProbeFleet" ? { ok: true, latency_ms: 212 } : {})),
    onChanged: vi.fn(async () => {}),
    onAddRegion: vi.fn(),
    ...overrides,
  };
}

describe("FleetCard", () => {
  it("saves a new Worker and then tests it", async () => {
    const p = props({ fleet: none, agents: [] });
    const screen = await render(FleetCard, p);

    await screen.getByLabelText("Worker URL").fill("https://fleet.example.workers.dev");
    await screen.getByLabelText("Shared key").fill(KEY);
    await screen.getByRole("button", { name: "Save and test" }).click();

    await vi.waitFor(() => expect(p.call).toHaveBeenCalledWith("testProbeFleet", {}));
    expect(p.call.mock.calls[0]).toEqual(["setProbeFleet", { url: "https://fleet.example.workers.dev", secret: KEY }]);
    expect(p.onChanged).toHaveBeenCalled();
  });

  it("puts a refused key under the key field and does not test", async () => {
    const call = vi.fn(async () => {
      throw new Error("The shared key must be at least 16 characters");
    });
    const screen = await render(FleetCard, props({ fleet: none, agents: [], call }));

    await screen.getByRole("button", { name: "Save and test" }).click();

    await expect.element(screen.getByRole("alert")).toHaveTextContent("at least 16 characters");
    await expect.element(screen.getByLabelText("Shared key")).toHaveAttribute("aria-invalid", "true");
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("keeps the stored key on an edit unless it is replaced", async () => {
    const p = props();
    const screen = await render(FleetCard, p);

    await screen.getByRole("button", { name: "Edit", exact: true }).click();
    await screen.getByRole("button", { name: "Save and test" }).click();

    await vi.waitFor(() => expect(p.call).toHaveBeenCalledWith("setProbeFleet", { url: saved.url }));
  });

  it("does not save an opened and empty new key", async () => {
    const p = props();
    const screen = await render(FleetCard, p);

    await screen.getByRole("button", { name: "Edit", exact: true }).click();
    await screen.getByRole("button", { name: "Replace key" }).click();
    await screen.getByRole("button", { name: "Save and test" }).click();

    await expect.element(screen.getByRole("alert")).toHaveTextContent("The shared key is required");
    expect(p.call).not.toHaveBeenCalled();
  });

  it("shows a failed test with its reason and marks the Worker", async () => {
    const call = vi.fn(async () => ({ ok: false, error: "the fleet could not be reached: fetch failed" }));
    const screen = await render(FleetCard, props({ call }));

    await expect.element(screen.getByText("Answering")).toBeInTheDocument();
    await screen.getByRole("button", { name: "Test connection" }).click();

    await expect.element(screen.getByRole("status")).toHaveTextContent("The fleet could not be reached: fetch failed");
    await expect.element(screen.getByRole("status")).toHaveTextContent("Check the URL");
    await expect.element(screen.getByText("Not answering")).toBeInTheDocument();
  });

  it("asks before removing the Worker, naming the regions left behind", async () => {
    const p = props();
    const screen = await render(FleetCard, p);

    await screen.getByRole("button", { name: "Remove", exact: true }).click();
    await expect.element(screen.getByRole("dialog")).toHaveTextContent("1 fleet region stays without a Worker");
    expect(p.call).not.toHaveBeenCalled();

    await screen.getByRole("button", { name: "Remove Worker" }).click();
    await vi.waitFor(() => expect(p.call).toHaveBeenCalledWith("deleteProbeFleet", {}));
  });
});

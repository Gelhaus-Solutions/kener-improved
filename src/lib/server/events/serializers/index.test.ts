import { describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", () => ({
  default: {
    getMaintenanceEventById: async (id: number) => ({
      id,
      maintenance_id: 5,
      status: "SCHEDULED",
      start_date_time: 1000,
      end_date_time: 4600,
    }),
    getMaintenanceById: async (id: number) => ({
      id,
      title: "Database upgrade",
      description: null,
      status: "ACTIVE",
      start_date_time: 1000,
      rrule: "FREQ=MINUTELY;COUNT=1",
      duration_seconds: 3600,
    }),
  },
}));
vi.mock("../../controllers/siteDataController.js", () => ({
  GetSiteURL: async () => "https://status.example.com",
}));

const { serializeAggregate } = await import("./index.js");

// docs/adr/0002: the public /maintenances/<id> route reads a bare id as an event id.
describe("maintenance urls", () => {
  it("links an occurrence by its own id", async () => {
    expect((await serializeAggregate("maintenance_event", "3"))?.url).toBe("https://status.example.com/maintenances/3");
  });

  it("links a maintenance with ?type=maintenance", async () => {
    expect((await serializeAggregate("maintenance", "5"))?.url).toBe(
      "https://status.example.com/maintenances/5?type=maintenance",
    );
  });
});

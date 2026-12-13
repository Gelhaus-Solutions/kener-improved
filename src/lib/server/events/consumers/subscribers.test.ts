import { describe, expect, it, vi } from "vitest";
import type { OutboxEvent } from "../types.js";

vi.mock("../../db/db.js", () => ({
  default: {
    getMaintenanceEventById: async (id: number) => ({
      id,
      maintenance_id: 5,
      status: "SCHEDULED",
      start_date_time: 1767225600,
      end_date_time: 1767229200,
    }),
    getMaintenanceById: async () => ({ id: 5, title: "Database upgrade", description: null, is_global: "YES" }),
    getMonitorsByMaintenanceId: async () => [],
    getSubscriberMethodById: async (id: number) => ({ id, method_value: "reader@example.com" }),
  },
}));
vi.mock("../../controllers/siteDataController.js", () => ({
  GetAllSiteData: async () => ({
    siteURL: "https://status.example.com",
    siteName: "Status",
    logo: "",
    colors: { UP: "", DOWN: "", DEGRADED: "", MAINTENANCE: "" },
  }),
}));
vi.mock("../../controllers/generalTemplateController.js", () => ({
  GetGeneralEmailTemplateById: async () => ({ template_html_body: "", template_subject: "", template_text_body: "" }),
}));
vi.mock("../../controllers/userSubscriptionsController.js", () => ({ ResolveRecipients: async () => [] }));
vi.mock("../../queues/emailQueue.js", () => ({ default: { push: vi.fn() } }));

const { subscribersConsumer } = await import("./subscribers.js");

const scheduled = (payload: Record<string, unknown>) =>
  ({
    event_id: "01TEST",
    type: "maintenance.scheduled",
    aggregate_type: "maintenance_event",
    aggregate_id: "3",
    payload: JSON.stringify({ maintenance_event_id: 3, ...payload }),
    occurred_at: 1767225600,
  }) as unknown as OutboxEvent;

const subjectOf = async (event: OutboxEvent) => {
  const result = await subscribersConsumer.deliver(event, { target_type: "subscriber_method", target_id: "1" }, {
    dryRun: true,
  } as never);
  return JSON.parse(String(result.request_body)).variables.update_subject;
};

describe("subscribers consumer, maintenance.scheduled", () => {
  it("renders a moved occurrence as rescheduled, like the controller sends it (KENER-158)", async () => {
    expect(await subjectOf(scheduled({ rescheduled: true }))).toBe("Maintenance Rescheduled: Database upgrade");
  });

  it("renders a new occurrence as created", async () => {
    expect(await subjectOf(scheduled({}))).toBe("Maintenance Created: Database upgrade");
  });
});

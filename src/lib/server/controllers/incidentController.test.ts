import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, emit } = vi.hoisted(() => ({
  db: {
    withTransaction: vi.fn(async (fn: () => unknown) => fn()),
    getIncidentMonitorsByIncidentID: vi.fn(async () => []),
    getIncidentById: vi.fn(),
    insertIncidentComment: vi.fn(),
    updateIncident: vi.fn(),
    setIncidentEndTimeToNull: vi.fn(),
    getMonitorsByIncidentId: vi.fn(),
    createIncident: vi.fn(),
    getMonitorByTag: vi.fn(),
    insertIncidentMonitorWithMerge: vi.fn(),
    getSubscriberMethodById: vi.fn(async (id: number) => ({ id, method_value: "reader@example.com" })),
  },
  emit: vi.fn(async (_input: { type: string; payload?: unknown; aggregate_id?: unknown; suppress?: boolean }) => ({
    event_id: "evt-1",
  })),
}));
vi.mock("../db/db.js", () => ({ default: db }));
vi.mock("../events/emit.js", () => ({ emit }));
vi.mock("../events/eventContext.js", () => ({ currentOrgId: () => 1 }));
vi.mock("./siteDataController.js", () => ({
  GetAllSiteData: vi.fn(async () => ({ siteURL: "https://status.example.com", siteName: "Example", colors: {} })),
}));
vi.mock("./generalTemplateController.js", () => ({
  GetGeneralEmailTemplateById: async () => ({ template_html_body: "", template_subject: "", template_text_body: "" }),
}));
vi.mock("./userSubscriptionsController.js", () => ({ ResolveRecipients: async () => [] }));
vi.mock("../queues/emailQueue.js", () => ({ default: { push: vi.fn() } }));

import { AddIncidentComment, CreateNewIncidentWithCommentAndMonitor } from "./incidentController.js";
import { alertIncidentComponentImpact } from "../incidents/impact.js";
import subscribersConsumer from "../events/consumers/subscribers.js";
import type { OutboxEvent } from "../events/types.js";

const incident = {
  id: 12,
  title: "Checkout is slow",
  state: "INVESTIGATING",
  incident_type: "INCIDENT",
  is_global: "YES",
  start_date_time: 1000,
  end_date_time: null,
};

// What a subscriber is mailed for the comment just posted: the event the controller
// emitted, rendered by the `subscribers` consumer.
async function pushedVariables() {
  const comments = emit.mock.calls.map(([input]) => input).filter((input) => input.type === "incident.comment_added");
  expect(comments).toHaveLength(1);
  const [comment] = comments;
  expect(comment.suppress).toBeFalsy();
  const event = {
    event_id: "evt-1",
    type: comment.type,
    aggregate_id: String(comment.aggregate_id),
    payload: JSON.stringify(comment.payload),
    occurred_at: 2000,
    suppress: false,
  } as unknown as OutboxEvent;
  const result = await subscribersConsumer.deliver(
    event,
    { target_type: "subscriber_method", target_id: "1" },
    {
      dryRun: true,
    },
  );
  expect(result.ok, String(result.error)).toBe(true);
  return JSON.parse(String(result.request_body)).variables;
}

describe("AddIncidentComment: subscriber mail variables", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.getIncidentById.mockResolvedValue(incident);
    db.insertIncidentComment.mockImplementation(async (_id: number, comment: string, state: string) => ({
      id: 99,
      comment,
      state,
    }));
  });

  it("flags the comment's state and the worst monitor impact", async () => {
    db.getMonitorsByIncidentId.mockResolvedValue([
      { monitor_tag: "api", monitor_impact: "DEGRADED" },
      { monitor_tag: "web", monitor_impact: "DOWN" },
    ]);

    await AddIncidentComment(12, "Looking into it", "INVESTIGATING", 2000);

    expect(await pushedVariables()).toMatchObject({
      update_state: "INVESTIGATING",
      is_investigating: true,
      is_identified: false,
      is_monitoring: false,
      is_resolved: false,
      incident_impact: "DOWN",
      is_down: true,
      is_degraded: false,
    });
  });

  it("reads degraded when no monitor is down", async () => {
    db.getMonitorsByIncidentId.mockResolvedValue([{ monitor_tag: "api", monitor_impact: "DEGRADED" }]);

    await AddIncidentComment(12, "Fixed", "RESOLVED", 3000);

    expect(await pushedVariables()).toMatchObject({
      is_resolved: true,
      is_investigating: false,
      incident_impact: "DEGRADED",
      is_down: false,
      is_degraded: true,
    });
  });

  it("still sends the mail, without impact, when the monitors cannot be read", async () => {
    db.getMonitorsByIncidentId.mockRejectedValue(new Error("connection reset"));

    await AddIncidentComment(12, "Looking into it", "INVESTIGATING", 2000);

    expect(await pushedVariables()).toMatchObject({
      is_investigating: true,
      incident_impact: "",
      is_down: false,
      is_degraded: false,
    });
  });

  it("leaves the impact empty for an incident without monitors", async () => {
    db.getMonitorsByIncidentId.mockResolvedValue([]);

    await AddIncidentComment(12, "We know why", "IDENTIFIED", 2500);

    expect(await pushedVariables()).toMatchObject({
      is_identified: true,
      incident_impact: "",
      is_down: false,
      is_degraded: false,
    });
  });

  it("rejects a RESOLVED comment dated before the incident start, and saves and sends nothing", async () => {
    await expect(AddIncidentComment(12, "Fixed", "RESOLVED", 900)).rejects.toThrow(
      "A RESOLVED comment cannot be dated before the incident start",
    );

    expect(db.insertIncidentComment).not.toHaveBeenCalled();
    expect(db.updateIncident).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });
});

describe("CreateNewIncidentWithCommentAndMonitor", () => {
  let attached: Array<{ monitor_tag: string; monitor_impact: string }>;

  beforeEach(() => {
    vi.clearAllMocks();
    attached = [];
    db.createIncident.mockResolvedValue({ id: 12 });
    db.getIncidentById.mockResolvedValue(incident);
    db.getMonitorByTag.mockResolvedValue({ tag: "web" });
    db.insertIncidentMonitorWithMerge.mockImplementation(
      async (row: { monitor_tag: string; monitor_impact: string }) => {
        attached.push(row);
      },
    );
    db.getMonitorsByIncidentId.mockImplementation(async () => [...attached]);
    db.insertIncidentComment.mockImplementation(async (_id: number, comment: string, state: string) => ({
      id: 99,
      comment,
      state,
    }));
  });

  // Fork: the caller maps the alert to a component impact with
  // `alertIncidentComponentImpact` (B7), so the helper takes the impact itself.
  const create = (alertValue: string, alertFor = "STATUS") =>
    CreateNewIncidentWithCommentAndMonitor(
      { title: "web alert", start_date_time: 1000 } as Parameters<typeof CreateNewIncidentWithCommentAndMonitor>[0],
      "Alert triggered",
      "web",
      alertIncidentComponentImpact(alertFor, alertValue),
    );

  it.each([
    ["a STATUS DOWN alert", "STATUS", "DOWN", "DOWN"],
    ["a STATUS DEGRADED alert", "STATUS", "DEGRADED", "DEGRADED"],
    ["a LATENCY alert, whose value is a threshold in ms", "LATENCY", "1000", "DEGRADED"],
    ["an UPTIME alert, whose value is a percentage", "UPTIME", "99.5", "DEGRADED"],
  ])(
    "attaches the monitor for %s before the opening comment, so its mail carries the impact",
    async (_, alertFor, alertValue, impact) => {
      await expect(create(alertValue, alertFor)).resolves.toEqual({ incident_id: 12 });

      expect(attached).toMatchObject([{ incident_id: 12, monitor_tag: "web", monitor_impact: impact }]);
      expect(db.insertIncidentMonitorWithMerge.mock.invocationCallOrder[0]).toBeLessThan(
        db.insertIncidentComment.mock.invocationCallOrder[0],
      );
      expect(await pushedVariables()).toMatchObject({
        is_investigating: true,
        incident_impact: impact,
        is_down: impact === "DOWN",
        is_degraded: impact === "DEGRADED",
      });
    },
  );

  it("attaches a STATUS UP alert's monitor at no impact, so a healthy monitor is not called degraded", async () => {
    await expect(create("UP")).resolves.toEqual({ incident_id: 12 });

    // OPERATIONAL projects onto a null `monitor_impact`: no overlay row's worth of impact.
    expect(attached).toMatchObject([{ incident_id: 12, monitor_tag: "web", monitor_impact: null }]);
    expect(db.insertIncidentComment).toHaveBeenCalledOnce();
    expect(await pushedVariables()).toMatchObject({
      is_investigating: true,
      incident_impact: "",
      is_down: false,
      is_degraded: false,
    });
  });

  it("gives an alert type it does not know the cautious degraded impact (B7)", async () => {
    await expect(create("DOWN", "SOMETHING_NEW")).resolves.toEqual({ incident_id: 12 });

    expect(attached).toMatchObject([{ incident_id: 12, monitor_tag: "web", monitor_impact: "DEGRADED" }]);
    expect(await pushedVariables()).toMatchObject({ incident_impact: "DEGRADED", is_down: false, is_degraded: true });
  });

  it("still posts the opening comment and its mail when the monitor cannot be attached, then raises", async () => {
    db.getMonitorByTag.mockResolvedValue(undefined);

    await expect(create("DOWN")).rejects.toThrow("Monitor with tag web does not exist");

    expect(db.insertIncidentComment).toHaveBeenCalledOnce();
    expect(await pushedVariables()).toMatchObject({ is_investigating: true, incident_impact: "" });
  });
});

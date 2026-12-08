import { describe, expect, it } from "vitest";
import { IsValidMaintenanceNotificationSettings } from "./server/controllers/validators.js";
import {
  dueReminder,
  eventWindowSeconds,
  leadTimesBodyError,
  leadTimesToMinutes,
  parseLeadTimeMinutes,
  parseLeadTimeText,
  noticeBodyError,
  passedLead,
  readNotice,
  readStoredLeadTimes,
  readyBufferSeconds,
  resolveLeadTimes,
  sendsNotice,
  serializeLeadTimes,
  serializeNotice,
} from "./maintenanceLeadTimes.js";

const H = 3600;
const D = 86400;

describe("parseLeadTimeMinutes", () => {
  it("sorts largest first and drops duplicates", () => {
    expect(parseLeadTimeMinutes([60, 1440, 60])).toEqual({ ok: true, seconds: [D, H] });
  });

  it("rejects what is not a whole number of minutes", () => {
    expect(parseLeadTimeMinutes([1.5]).ok).toBe(false);
    expect(parseLeadTimeMinutes(["60"]).ok).toBe(false);
    expect(parseLeadTimeMinutes("60").ok).toBe(false);
  });

  it("rejects zero, negative and more than 90 days", () => {
    expect(parseLeadTimeMinutes([0]).ok).toBe(false);
    expect(parseLeadTimeMinutes([-5]).ok).toBe(false);
    expect(parseLeadTimeMinutes([90 * 1440 + 1]).ok).toBe(false);
    expect(parseLeadTimeMinutes([90 * 1440]).ok).toBe(true);
  });

  it("refuses more than eight", () => {
    expect(parseLeadTimeMinutes([1, 2, 3, 4, 5, 6, 7, 8, 9]).ok).toBe(false);
    expect(parseLeadTimeMinutes([1, 2, 3, 4, 5, 6, 7, 8]).ok).toBe(true);
  });
});

describe("parseLeadTimeText", () => {
  it("reads commas and spaces", () => {
    expect(parseLeadTimeText("1440, 60 15")).toEqual({ ok: true, seconds: [D, H, 900] });
  });

  it("reads an empty text as no list", () => {
    expect(parseLeadTimeText("  ")).toEqual({ ok: true, seconds: [] });
  });

  it("names the part it cannot read", () => {
    expect(parseLeadTimeText("60, soon")).toEqual({ ok: false, error: "'soon' is not a whole number of minutes" });
  });
});

describe("storage", () => {
  it("round-trips through the column", () => {
    const stored = serializeLeadTimes([D, H]);
    expect(stored).toBe("[1440,60]");
    expect(readStoredLeadTimes(stored)).toEqual([D, H]);
  });

  it("stores null for an empty list and reads garbage as no override", () => {
    expect(serializeLeadTimes([])).toBeNull();
    expect(serializeLeadTimes(null)).toBeNull();
    expect(readStoredLeadTimes("not json")).toBeNull();
    expect(readStoredLeadTimes("[0]")).toBeNull();
    expect(readStoredLeadTimes(null)).toBeNull();
  });
});

describe("resolveLeadTimes", () => {
  it("prefers the maintenance's own list", () => {
    expect(resolveLeadTimes("[30]", { reminder_lead_times_minutes: [1440], reminder_buffer_hours: 2 })).toEqual([1800]);
  });

  it("then the site list", () => {
    expect(resolveLeadTimes(null, { reminder_lead_times_minutes: [60, 1440], reminder_buffer_hours: 2 })).toEqual([
      D,
      H,
    ]);
  });

  it("then the old buffer, which keeps today's behaviour for an untouched site", () => {
    expect(resolveLeadTimes(null, { reminder_buffer_hours: 1 })).toEqual([H]);
    expect(resolveLeadTimes(null, { reminder_buffer_hours: 3 })).toEqual([3 * H]);
  });

  it("never returns an empty list", () => {
    expect(resolveLeadTimes(null, {})).toEqual([H]);
    expect(resolveLeadTimes(null, { reminder_lead_times_minutes: [], reminder_buffer_hours: 0 })).toEqual([H]);
    expect(resolveLeadTimes(null, { reminder_lead_times_minutes: [0] })).toEqual([H]);
  });
});

describe("passedLead", () => {
  const leads = [D, H];

  it("is null while no lead is reached", () => {
    expect(passedLead(leads, 1000 + 2 * D, 1000)).toBeNull();
  });

  it("is the smallest lead already reached", () => {
    expect(passedLead(leads, 1000 + 3 * H, 1000)).toBe(D);
    expect(passedLead(leads, 1000 + 30 * 60, 1000)).toBe(H);
  });
});

describe("dueReminder", () => {
  const leads = [D, H];
  const now = 10_000_000;

  it("is null before the first lead", () => {
    expect(dueReminder(leads, null, now + 2 * D, now)).toBeNull();
  });

  it("fires the largest lead first, and it is not final", () => {
    expect(dueReminder(leads, null, now + D - 10, now)).toEqual({ lead: D, final: false });
  });

  it("does not fire a lead twice", () => {
    expect(dueReminder(leads, D, now + D - 10, now)).toBeNull();
  });

  it("fires the smallest lead last, and it is final", () => {
    expect(dueReminder(leads, D, now + H - 10, now)).toEqual({ lead: H, final: true });
  });

  it("collapses several due leads into the smallest", () => {
    expect(dueReminder(leads, null, now + H - 10, now)).toEqual({ lead: H, final: true });
  });

  it("is null once the window has opened", () => {
    expect(dueReminder(leads, null, now, now)).toBeNull();
    expect(dueReminder(leads, null, now - 5, now)).toBeNull();
  });

  it("a single lead is the old buffer: one final reminder", () => {
    expect(dueReminder([H], null, now + H, now)).toEqual({ lead: H, final: true });
    expect(readyBufferSeconds([H])).toBe(H);
  });
});

describe("the settings validator", () => {
  const settings = (extra: object) => JSON.stringify({ event_types: {}, reminder_buffer_hours: 1, ...extra });

  it("accepts the settings an untouched site has", () => {
    expect(IsValidMaintenanceNotificationSettings(settings({}))).toBe(true);
  });

  it("accepts a good lead time list and refuses a bad or empty one", () => {
    expect(IsValidMaintenanceNotificationSettings(settings({ reminder_lead_times_minutes: [1440, 60] }))).toBe(true);
    expect(IsValidMaintenanceNotificationSettings(settings({ reminder_lead_times_minutes: [0] }))).toBe(false);
    expect(IsValidMaintenanceNotificationSettings(settings({ reminder_lead_times_minutes: [] }))).toBe(false);
    expect(IsValidMaintenanceNotificationSettings("not json")).toBe(false);
  });
});

describe("the API shape", () => {
  it("reads the column as minutes", () => {
    expect(leadTimesToMinutes("[1440,60]")).toEqual([1440, 60]);
    expect(leadTimesToMinutes(null)).toBeNull();
  });

  it("names a bad body and lets an absent or null one through", () => {
    expect(leadTimesBodyError(undefined)).toBeNull();
    expect(leadTimesBodyError(null)).toBeNull();
    expect(leadTimesBodyError([60])).toBeNull();
    expect(leadTimesBodyError([0])).toMatch(/^reminder_lead_times:/);
    expect(leadTimesBodyError("60")).toMatch(/^reminder_lead_times:/);
  });
});

describe("eventWindowSeconds", () => {
  it("is 7 days unless the largest lead needs the occurrence earlier", () => {
    expect(eventWindowSeconds([D, H])).toBe(7 * D);
    expect(eventWindowSeconds([7 * D, H])).toBe(7 * D + 2 * H);
    expect(eventWindowSeconds([90 * D])).toBe(90 * D + 2 * H);
  });
});

describe("a window's own start and end notice", () => {
  it("wins over the site switch, which decides when it says nothing", () => {
    expect(sendsNotice("YES", false)).toBe(true);
    expect(sendsNotice("NO", true)).toBe(false);
    expect(sendsNotice(null, true)).toBe(true);
    expect(sendsNotice(undefined, undefined)).toBe(false);
  });

  it("round-trips through the column and refuses anything but a boolean or null", () => {
    for (const value of [true, false, null]) expect(readNotice(serializeNotice(value))).toBe(value);
    expect(noticeBodyError("notify_ended", undefined)).toBeNull();
    expect(noticeBodyError("notify_ended", "NO")).toMatch(/notify_ended/);
  });
});

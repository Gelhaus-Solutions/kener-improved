<<<<<<< HEAD
import { describe, it, expect, vi, beforeEach } from "vitest";
import GC from "../../global-constants.js";
import type { HeartbeatMonitor, HeartbeatMonitorTypeData } from "../types/monitor.js";

const nowMock = vi.hoisted(() => ({ value: 0 }));
const cacheMock = vi.hoisted(() => ({ value: null as unknown }));
const dbMock = vi.hoisted(() => ({ value: undefined as unknown }));

vi.mock("../tool.js", () => ({
  GetNowTimestampUTCInMs: () => nowMock.value,
}));
vi.mock("../cache/setGet.js", () => ({
  GetLastHeartbeat: async () => cacheMock.value,
}));
vi.mock("../controllers/monitorsController.js", () => ({
  GetLastHeartbeat: async () => dbMock.value,
}));

const { default: HeartbeatCall } = await import("./heartbeatCall.js");

const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
const ms = (iso: string) => new Date(iso).getTime();

function monitor(typeData: Partial<HeartbeatMonitorTypeData>): HeartbeatMonitor {
  return {
    tag: "nightly-backup",
    type_data: {
      degradedRemainingMinutes: 5,
      downRemainingMinutes: 10,
      secretString: "s",
      ...typeData,
    },
  } as HeartbeatMonitor;
}

const DAILY_0200: Partial<HeartbeatMonitorTypeData> = {
  expectedCron: "0 2 * * *",
  cronTimezone: "UTC",
  graceMinutes: 15,
};

beforeEach(() => {
  cacheMock.value = null;
  dbMock.value = undefined;
});

describe("HeartbeatCall without a schedule", () => {
  it("keeps the original timeout behaviour", async () => {
    nowMock.value = ms("2026-09-12T10:00:00Z");
    cacheMock.value = { timestamp: sec("2026-09-12T09:58:00Z") };
    expect((await new HeartbeatCall(monitor({})).execute()).status).toBe(GC.UP);

    cacheMock.value = { timestamp: sec("2026-09-12T09:52:00Z") };
    expect((await new HeartbeatCall(monitor({})).execute()).status).toBe(GC.DEGRADED);

    cacheMock.value = { timestamp: sec("2026-09-12T09:45:00Z") };
    expect((await new HeartbeatCall(monitor({})).execute()).status).toBe(GC.DOWN);
  });

  it("reports NO_DATA when nothing has ever checked in", async () => {
    nowMock.value = ms("2026-09-12T10:00:00Z");
    expect((await new HeartbeatCall(monitor({})).execute()).status).toBe(GC.NO_DATA);
  });
});

describe("HeartbeatCall with a schedule", () => {
  it("is UP once the nightly run has checked in, however long ago", async () => {
    // The case a timeout gets wrong: 08:00 after a 02:00 run is healthy.
    nowMock.value = ms("2026-09-12T10:00:00Z");
    cacheMock.value = { timestamp: sec("2026-09-12T02:00:30Z") };

    expect((await new HeartbeatCall(monitor(DAILY_0200)).execute()).status).toBe(GC.UP);
  });

  it("is DEGRADED at 02:16 when the run did not arrive", async () => {
    // And promptly: a timeout could not flag this until hours later.
    nowMock.value = ms("2026-09-12T02:16:00Z");
    cacheMock.value = { timestamp: sec("2026-09-11T02:00:30Z") };

    const got = await new HeartbeatCall(monitor(DAILY_0200)).execute();
    expect(got.status).toBe(GC.DEGRADED);
    expect(got.error_message).toContain("grace exceeded");
  });

  it("is still UP inside the grace period", async () => {
    nowMock.value = ms("2026-09-12T02:10:00Z");
    cacheMock.value = { timestamp: sec("2026-09-11T02:00:30Z") };

    expect((await new HeartbeatCall(monitor(DAILY_0200)).execute()).status).toBe(GC.UP);
  });

  it("escalates to DOWN once a second window is missed", async () => {
    nowMock.value = ms("2026-09-12T02:16:00Z");
    cacheMock.value = { timestamp: sec("2026-09-10T02:00:30Z") };

    const got = await new HeartbeatCall(monitor(DAILY_0200)).execute();
    expect(got.status).toBe(GC.DOWN);
    expect(got.error_message).toContain("2 expected runs");
  });

  it("names the expected time in the schedule's own timezone", async () => {
    // 02:00 Berlin is 00:00Z. The operator wrote 02:00 and must read 02:00.
    nowMock.value = ms("2026-09-12T01:00:00Z");
    cacheMock.value = { timestamp: sec("2026-09-11T00:00:30Z") };

    const got = await new HeartbeatCall(monitor({ ...DAILY_0200, cronTimezone: "Europe/Berlin" })).execute();

    expect(got.status).toBe(GC.DEGRADED);
    expect(got.error_message).toContain("02:00");
    expect(got.error_message).toContain("Europe/Berlin");
  });

  it("falls back to the timeout when the pattern does not parse", async () => {
    // A typo must not take the monitor down.
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    nowMock.value = ms("2026-09-12T10:00:00Z");
    cacheMock.value = { timestamp: sec("2026-09-12T09:58:00Z") };

    const got = await new HeartbeatCall(monitor({ ...DAILY_0200, expectedCron: "every night please" })).execute();

    expect(got.status).toBe(GC.UP);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("ignores a blank pattern and uses the timeout", async () => {
    nowMock.value = ms("2026-09-12T10:00:00Z");
    cacheMock.value = { timestamp: sec("2026-09-12T09:45:00Z") };

    expect((await new HeartbeatCall(monitor({ expectedCron: "   " })).execute()).status).toBe(GC.DOWN);
  });
});

describe("HeartbeatCall with a reported outcome", () => {
  it("is DOWN when the run reported a non-zero exit code", async () => {
    nowMock.value = ms("2026-09-12T02:01:00Z");
    cacheMock.value = { timestamp: sec("2026-09-12T02:00:30Z"), exitCode: 2 };

    const got = await new HeartbeatCall(monitor(DAILY_0200)).execute();
    expect(got.status).toBe(GC.DOWN);
    expect(got.error_message).toContain("exit code 2");
  });

  it("lets an explicit failure outrank a schedule that is satisfied", async () => {
    // The job checked in punctually and said it failed. Silence-based rules
    // cannot see this and would call it healthy.
    nowMock.value = ms("2026-09-12T10:00:00Z");
    cacheMock.value = { timestamp: sec("2026-09-12T02:00:30Z"), exitCode: 1 };

    expect((await new HeartbeatCall(monitor(DAILY_0200)).execute()).status).toBe(GC.DOWN);
  });

  it("treats exit code zero as success", async () => {
    nowMock.value = ms("2026-09-12T10:00:00Z");
    cacheMock.value = { timestamp: sec("2026-09-12T02:00:30Z"), exitCode: 0 };

    expect((await new HeartbeatCall(monitor(DAILY_0200)).execute()).status).toBe(GC.UP);
  });

  it("charts the reported run duration instead of time since the ping", async () => {
    nowMock.value = ms("2026-09-12T10:00:00Z");
    cacheMock.value = { timestamp: sec("2026-09-12T02:00:30Z"), durationMs: 4321 };

    expect((await new HeartbeatCall(monitor(DAILY_0200)).execute()).latency).toBe(4321);
  });

  it("falls back to time since the ping when no duration was reported", async () => {
    nowMock.value = ms("2026-09-12T10:00:00Z");
    cacheMock.value = { timestamp: sec("2026-09-12T09:59:00Z") };

    expect((await new HeartbeatCall(monitor({})).execute()).latency).toBe(60_000);
  });

  it("recovers a failed run from the signal row after a cache flush", async () => {
    nowMock.value = ms("2026-09-12T10:00:00Z");
    cacheMock.value = null;
    dbMock.value = { timestamp: sec("2026-09-12T02:00:30Z"), status: GC.DOWN, latency: 990 };

    const got = await new HeartbeatCall(monitor(DAILY_0200)).execute();
    expect(got.status).toBe(GC.DOWN);
    expect(got.latency).toBe(990);
  });

  it("recovers a healthy run from the signal row after a cache flush", async () => {
    nowMock.value = ms("2026-09-12T10:00:00Z");
    cacheMock.value = null;
    dbMock.value = { timestamp: sec("2026-09-12T02:00:30Z"), status: GC.UP, latency: 0 };

    expect((await new HeartbeatCall(monitor(DAILY_0200)).execute()).status).toBe(GC.UP);
=======
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { HeartbeatMonitor, HeartbeatMonitorTypeData } from "../types/monitor";

const { cached, stored } = vi.hoisted(() => ({ cached: vi.fn(), stored: vi.fn() }));
vi.mock("../cache/setGet.js", () => ({ GetLastHeartbeat: cached, AddSearchedHeartbeat: async () => {} }));
vi.mock("../controllers/monitorsController.js", () => ({ GetLastHeartbeat: stored }));

import HeartbeatCall from "./heartbeatCall";

const NOW = new Date("2026-01-01T12:00:00Z");

async function check(option: Record<string, unknown>, minutesAgo: number | null) {
  cached.mockResolvedValue(minutesAgo === null ? null : { timestamp: NOW.getTime() - minutesAgo * 60_000 });
  stored.mockResolvedValue(undefined);
  const type_data = { degradedRemainingMinutes: 5, downRemainingMinutes: 10, ...option } as HeartbeatMonitorTypeData;
  return new HeartbeatCall({ tag: "hb", type_data } as HeartbeatMonitor).execute();
}

const result = (status: string, minutesAgo: number, late?: number) => ({
  status,
  latency: minutesAgo * 60_000,
  type: "REALTIME",
  ...(late && { error_message: `No heartbeat received in the last ${late} minutes` }),
});
const never = { status: "NO_DATA", latency: null, type: "REALTIME", error_message: "No heartbeat received yet" };

beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterAll(() => {
  vi.useRealTimers();
});

describe("HeartbeatCall.execute with thresholds of 5 and 10 minutes", () => {
  it("keeps a reading of 0 for a heartbeat of this moment", async () => {
    expect(await check({}, 0)).toEqual(result("UP", 0));
  });

  it.each([
    ["missing", {}],
    ["false", { disableDegraded: false }],
    ['the string "false"', { disableDegraded: "false" }],
  ])("is DEGRADED between the two thresholds when disableDegraded is %s", async (_name, option) => {
    expect(await check(option, 4)).toEqual(result("UP", 4));
    expect(await check(option, 6)).toEqual(result("DEGRADED", 6, 5));
    expect(await check(option, 10)).toEqual(result("DEGRADED", 10, 5));
    expect(await check(option, 11)).toEqual(result("DOWN", 11, 10));
    expect(await check(option, null)).toEqual(never);
  });

  it("goes from UP straight to DOWN when disableDegraded is true", async () => {
    const option = { disableDegraded: true };
    expect(await check(option, 4)).toEqual(result("UP", 4));
    expect(await check(option, 6)).toEqual(result("UP", 6));
    expect(await check(option, 10)).toEqual(result("UP", 10));
    expect(await check(option, 11)).toEqual(result("DOWN", 11, 10));
    expect(await check(option, null)).toEqual(never);
>>>>>>> c9d5a27a6e2ef23e8fa1312301d6505d8d23f511
  });
});

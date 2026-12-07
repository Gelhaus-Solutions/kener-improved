import { describe, expect, it } from "vitest";
import {
  checkedLocally,
  fleetAgentState,
  fleetOnly,
  locationName,
  sharedRegionNote,
  testFailureHint,
  workerState,
  type ViewAgent,
} from "./fleetView";

function fleet(patch: Partial<ViewAgent> = {}): ViewAgent {
  return {
    name: "Fleet Western Europe",
    transport: "FLEET",
    status: "ACTIVE",
    connection_state: "CONNECTED",
    capabilities: ["API"],
    last_seen_at: 1000,
    ...patch,
  };
}

function daemon(patch: Partial<ViewAgent> = {}): ViewAgent {
  return fleet({ name: "fra-1", transport: "WS", capabilities: ["API", "TCP"], ...patch });
}

describe("fleetAgentState", () => {
  it("words each stored state", () => {
    expect(fleetAgentState(fleet(), true)).toBe("answering");
    expect(fleetAgentState(fleet({ connection_state: "OFFLINE" }), true)).toBe("not_answering");
    expect(fleetAgentState(fleet({ connection_state: "DISCONNECTED" }), true)).toBe("not_called");
  });

  it("drops the stored state once the Worker is gone", () => {
    expect(fleetAgentState(fleet(), false)).toBe("no_worker");
  });
});

describe("workerState", () => {
  it("is unknown without a fleet region, even after a test", () => {
    expect(workerState([daemon()], null)).toBeNull();
    expect(workerState([], { ok: true })).toBeNull();
  });

  it("is unknown until a region has been called", () => {
    expect(workerState([fleet({ connection_state: "DISCONNECTED", last_seen_at: null })], null)).toBeNull();
  });

  it("follows the regions", () => {
    expect(workerState([fleet()], null)).toBe("answering");
    expect(workerState([fleet({ connection_state: "OFFLINE" })], null)).toBe("not_answering");
  });

  it("reports a failure beside a region that was not in the failed call", () => {
    const agents = [fleet({ connection_state: "OFFLINE", last_seen_at: 2000 }), fleet({ last_seen_at: 1000 })];
    expect(workerState(agents, null)).toBe("not_answering");
  });

  it("ignores an old failure once a call has been answered since", () => {
    const agents = [fleet({ connection_state: "OFFLINE", last_seen_at: 1000 }), fleet({ last_seen_at: 5000 })];
    expect(workerState(agents, null)).toBe("answering");
  });

  it("ignores a disabled region", () => {
    const agents = [fleet({ status: "DISABLED", connection_state: "OFFLINE", last_seen_at: 9000 }), fleet()];
    expect(workerState(agents, null)).toBe("answering");
  });

  it("lets a test made just now win over the stored states", () => {
    expect(workerState([fleet()], { ok: false })).toBe("not_answering");
    expect(workerState([fleet({ connection_state: "OFFLINE" })], { ok: true })).toBe("answering");
  });
});

describe("checkedLocally", () => {
  it("marks a type the fleet cannot run where only the fleet serves", () => {
    expect(checkedLocally([fleet()], "TCP")).toBe(true);
    expect(checkedLocally([fleet()], "API")).toBe(false);
  });

  it("does not mark a type another agent in the region runs", () => {
    expect(checkedLocally([fleet(), daemon()], "TCP")).toBe(false);
    expect(checkedLocally([fleet(), daemon({ capabilities: null })], "DNS")).toBe(false);
  });

  it("marks it when the daemon that could run it is disabled", () => {
    expect(checkedLocally([fleet(), daemon({ status: "DISABLED" })], "TCP")).toBe(true);
  });

  it("leaves a region without an active agent, or an unknown type, unmarked", () => {
    expect(checkedLocally([], "TCP")).toBe(false);
    expect(checkedLocally([fleet({ status: "DISABLED" })], "TCP")).toBe(false);
    expect(checkedLocally([fleet()], undefined)).toBe(false);
  });
});

describe("region copy", () => {
  it("names the daemons beside the fleet", () => {
    expect(sharedRegionNote([daemon(), fleet()])).toBe(
      "fra-1 and the fleet answer as one vantage point and cast one vote. The fleet runs the API monitors only.",
    );
    expect(sharedRegionNote([fleet(), fleet()])).toMatch(/^These 2 fleet agents answer/);
  });

  it("has nothing to add without a second agent or without the fleet", () => {
    expect(sharedRegionNote([fleet()])).toBeNull();
    expect(sharedRegionNote([daemon(), daemon()])).toBeNull();
  });

  it("knows a fleet-only region", () => {
    expect(fleetOnly([fleet()])).toBe(true);
    expect(fleetOnly([fleet(), daemon()])).toBe(false);
    expect(fleetOnly([])).toBe(false);
  });

  it("names a location, or shows the hint it does not know", () => {
    expect(locationName("weur")).toBe("Western Europe");
    expect(locationName("xyz")).toBe("xyz");
  });
});

describe("testFailureHint", () => {
  it("points at the URL or the key", () => {
    expect(testFailureHint("the fleet could not be reached: fetch failed")).toMatch(/URL/);
    expect(testFailureHint("the fleet answered 401")).toMatch(/key matches/);
    expect(testFailureHint("the fleet's response was not signed for this request")).toMatch(/key matches/);
    expect(testFailureHint("the fleet answered 503")).toMatch(/is set/);
  });

  it("adds nothing it does not know", () => {
    expect(testFailureHint("the fleet's response is not JSON")).toBeNull();
  });
});

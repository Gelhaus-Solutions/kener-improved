/**
 * KENER-227. What the probes screen says about the Cloudflare fleet.
 *
 * A fleet region is a probe agent with `transport = FLEET`. Kener calls the
 * Worker, nothing connects to Kener, and there is no Worker-level state: all of
 * it is derived here from the fleet agents.
 */

export interface ViewAgent {
  name: string;
  transport?: string;
  status: string;
  connection_state: string;
  capabilities: string[] | null;
  last_seen_at: number | null;
}

export interface FleetTest {
  ok: boolean;
  latency_ms?: number;
  error?: string;
}

/** The Durable Object location hints. `sam`, `afr` and `me` host no objects of their own. */
const LOCATIONS: Record<string, { name: string; note?: string }> = {
  wnam: { name: "Western North America" },
  enam: { name: "Eastern North America" },
  sam: { name: "South America", note: "runs from Eastern North America" },
  weur: { name: "Western Europe" },
  eeur: { name: "Eastern Europe" },
  apac: { name: "Asia-Pacific" },
  oc: { name: "Oceania" },
  afr: { name: "Africa", note: "runs from a nearby location" },
  me: { name: "Middle East", note: "runs from a nearby location" },
};

export function locationName(hint: string): string {
  return LOCATIONS[hint]?.name ?? hint;
}

export function locationNote(hint: string): string | null {
  return LOCATIONS[hint]?.note ?? null;
}

export function isFleetAgent(agent: { transport?: string }): boolean {
  return agent.transport === "FLEET";
}

export type FleetAgentState = "answering" | "not_answering" | "not_called" | "no_worker";

/**
 * One fleet row's state. Without a Worker the stored state is history: nothing
 * writes it any more.
 */
export function fleetAgentState(agent: ViewAgent, configured: boolean): FleetAgentState {
  if (!configured) return "no_worker";
  if (agent.connection_state === "CONNECTED") return "answering";
  if (agent.connection_state === "OFFLINE") return "not_answering";
  return "not_called";
}

/**
 * The Worker's state, or null when nothing is known.
 *
 * One call carries every fleet region, so one failure marks all that were in it.
 * A region left out keeps its old state, so a failure only counts when no region
 * has been answered more recently than the failing one last was.
 */
export function workerState(agents: ViewAgent[], test: FleetTest | null): "answering" | "not_answering" | null {
  const fleet = agents.filter(isFleetAgent);
  if (fleet.length === 0) return null;
  if (test) return test.ok ? "answering" : "not_answering";

  const active = fleet.filter((agent) => agent.status === "ACTIVE");
  const answered = active.filter((agent) => agent.connection_state === "CONNECTED");
  const latestAnswer = Math.max(0, ...answered.map((agent) => agent.last_seen_at ?? 0));
  const failing = active.some(
    (agent) => agent.connection_state === "OFFLINE" && (agent.last_seen_at ?? 0) >= latestAnswer,
  );
  if (failing) return "not_answering";
  return answered.length > 0 ? "answering" : null;
}

/** The line under a failed test, for the failures whose fix is known. */
export function testFailureHint(error: string): string | null {
  if (/could not be reached|answered 404/i.test(error)) return "Check the URL and that the Worker is deployed.";
  if (/answered 401|not signed/i.test(error)) return "Check that the key matches KENER_FLEET_SECRET on the Worker.";
  if (/answered 503/i.test(error)) return "Check that KENER_FLEET_SECRET is set on the Worker.";
  return null;
}

/**
 * Whether no active agent in a region can run this type, so the check stays on
 * this server. A region with no active agent is not marked: it says so itself.
 */
export function checkedLocally(regionAgents: ViewAgent[], monitorType: string | undefined): boolean {
  if (!monitorType) return false;
  const active = regionAgents.filter((agent) => agent.status === "ACTIVE");
  return active.length > 0 && active.every((a) => !!a.capabilities && !a.capabilities.includes(monitorType));
}

export function fleetOnly(regionAgents: ViewAgent[]): boolean {
  return regionAgents.length > 0 && regionAgents.every(isFleetAgent);
}

/** The note for a region the fleet shares with other agents, or null. */
export function sharedRegionNote(regionAgents: ViewAgent[]): string | null {
  if (regionAgents.length < 2 || !regionAgents.some(isFleetAgent)) return null;
  const daemons = regionAgents.filter((agent) => !isFleetAgent(agent)).map((agent) => agent.name);
  const who =
    daemons.length === 0
      ? `These ${regionAgents.length} fleet agents`
      : `${daemons.length === 1 ? daemons[0] : daemons.join(", ")} and the fleet`;
  return `${who} answer as one vantage point and cast one vote. The fleet runs the API monitors only.`;
}

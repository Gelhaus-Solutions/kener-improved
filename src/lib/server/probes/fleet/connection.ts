import db from "../../db/db.js";
import { runWithOrg } from "../../db/orgContext.js";
import { MERGED_REGION_ID } from "../../db/regions.js";
import type { ProbeAgentRecord } from "../../db/repositories/probes.js";
import { newMessageId, type AssignMessage } from "../protocol.js";
import type { ProbeConnection, PendingAssignment } from "../registry.js";
import { normaliseResult } from "../result.js";
import { REMOTE_SLACK_MS } from "../timing.js";
import { callFleet } from "./client.js";
import { loadFleetCredentials } from "./config.js";
import {
  FLEET_VERSION,
  MAX_CHECKS_PER_REQUEST,
  MAX_REQUEST_BYTES,
  isLocationHint,
  type FleetCheck,
  type FleetOutcome,
  type FleetRegionRequest,
  type LocationHint,
} from "./wire.js";

/**
 * A fleet region as a probe connection (KENER-112).
 *
 * `planProbeExecution` hands a check to whatever `ProbeConnection` it is given
 * by encoding an `assign` frame and calling `send`. A fleet region gets the same
 * thing, so the plan, the merge, the weights and the local fallback need no
 * change: `send` queues the check, and one short window later every check queued
 * for the same org leaves in a single signed request to the Worker. The Worker
 * answers them together and each outcome resolves the pending assignment it
 * belongs to.
 *
 * Every unhappy ending resolves a pending assignment as `gone` or `reject`,
 * which `runOnProbe` turns into null, the same as a dead probe.
 *
 * Nothing here registers in `registry.ts`. That registry is the set of sockets
 * this process holds, the sweeper reaps its entries on missed heartbeats, and a
 * fleet region has neither.
 */

/** How long a queued check waits for company before the request leaves. */
export const BATCH_WINDOW_MS = 150;

/** How long an agent row is reused before it is read again. */
const AGENT_TTL_MS = 15_000;

/** Stays under the Worker's body limit with room for the envelope. */
const MAX_CHUNK_BYTES = Math.floor(MAX_REQUEST_BYTES * 0.9);

/** `last_seen_at` is written at most this often while the state does not change. */
const SEEN_WRITE_INTERVAL_MS = 60_000;

/**
 * Calls must have failed for this long, with none answered between, before
 * `probe.offline` is raised. The same silence a probe socket is given.
 */
export const OFFLINE_EVENT_AFTER_MS = 90_000;

interface Queued {
  hint: LocationHint;
  check: FleetCheck;
  connection: ProbeConnection;
}

interface Cached {
  at: number;
  connection: ProbeConnection;
}

const connections = new Map<number, Cached>();
const queues = new Map<number, Queued[]>();
const timers = new Map<number, NodeJS.Timeout>();
const health = new Map<
  number,
  { state: string; wroteAt: number; failingSince: number | null; offlineRaised: boolean }
>();

/** Forgets every cached connection and queued check. Tests and shutdown. */
export function resetFleetConnections(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  queues.clear();
  connections.clear();
  health.clear();
}

/** Drops one agent's connection, so a changed or deleted row takes effect at once. */
export function dropFleetConnection(agentId: number): void {
  connections.delete(agentId);
}

/** Drops the connection and what was last recorded about it, so the next call writes the row again. */
export function forgetFleetAgent(agentId: number): void {
  connections.delete(agentId);
  health.delete(agentId);
}

/**
 * The connection for a fleet agent, or undefined when it cannot be used: the row
 * is gone or switched off, it has no valid location hint, or no Worker is
 * configured. Undefined is "not present", which is what the plan already treats
 * as "check it another way".
 */
export async function fleetConnectionFor(agentId: number): Promise<ProbeConnection | undefined> {
  const cached = connections.get(agentId);
  if (cached && Date.now() - cached.at < AGENT_TTL_MS)
    return usable(cached.connection.agent) ? cached.connection : undefined;

  let agent: ProbeAgentRecord | undefined;
  try {
    agent = await db.getProbeAgentById(agentId);
  } catch (error) {
    console.error(`Could not read fleet agent ${agentId}:`, error);
    return undefined;
  }
  if (!agent || !usable(agent)) {
    connections.delete(agentId);
    return undefined;
  }

  if (!(await loadFleetCredentials(agent.org_id))) return undefined;

  const existing = connections.get(agentId);
  if (existing) {
    // Same object, fresh row: assignments in flight belong to it.
    existing.connection.agent = agent;
    existing.at = Date.now();
    return existing.connection;
  }

  const connection: ProbeConnection = {
    agent,
    send: (frame) => enqueue(connection, frame),
    close: () => {},
    lastHeartbeatAt: Math.floor(Date.now() / 1000),
    missedHeartbeats: 0,
    disconnectedEmitted: false,
    pending: new Map(),
  };
  connections.set(agentId, { at: Date.now(), connection });
  return connection;
}

function usable(agent: ProbeAgentRecord): boolean {
  return agent.transport === "FLEET" && agent.status === "ACTIVE" && isLocationHint(agent.fleet_hint);
}

function enqueue(connection: ProbeConnection, frame: string): void {
  const check = checkFromFrame(frame);
  if (!check) {
    console.error(`Fleet agent ${connection.agent.id} was handed a frame it cannot send`);
    return;
  }
  const orgId = connection.agent.org_id;
  const queue = queues.get(orgId) ?? [];
  queue.push({ hint: connection.agent.fleet_hint as LocationHint, check, connection });
  queues.set(orgId, queue);

  if (!timers.has(orgId)) {
    const timer = setTimeout(() => {
      timers.delete(orgId);
      void flush(orgId);
    }, BATCH_WINDOW_MS);
    timer.unref?.();
    timers.set(orgId, timer);
  }
}

/**
 * The assign frame as the Worker wants it.
 *
 * The frame's `timeout_ms` already carries the dispatch slack, which is for the
 * waiter. The Worker is given the monitor's own timeout, so its answer lands
 * inside the waiter's deadline instead of racing it.
 */
function checkFromFrame(frame: string): FleetCheck | null {
  let message: Partial<AssignMessage>;
  try {
    message = JSON.parse(frame);
  } catch {
    return null;
  }
  if (message.type !== "assign" || typeof message.id !== "string") return null;
  if (typeof message.monitor_tag !== "string" || typeof message.monitor_type !== "string") return null;
  if (typeof message.ts !== "number" || typeof message.timeout_ms !== "number") return null;
  return {
    id: message.id,
    monitor_tag: message.monitor_tag,
    monitor_type: message.monitor_type,
    type_data: message.type_data,
    ts: message.ts,
    timeout_ms: Math.max(1, message.timeout_ms - REMOTE_SLACK_MS),
  };
}

async function flush(orgId: number): Promise<void> {
  const entries = queues.get(orgId) ?? [];
  queues.delete(orgId);
  if (entries.length === 0) return;

  const credentials = await loadFleetCredentials(orgId);
  if (!credentials) {
    for (const entry of entries) settleGone(entry, "no fleet is configured");
    return;
  }

  await Promise.all(chunk(entries).map((part) => exchange(orgId, credentials, part)));
}

/** Splits to the Worker's check and byte limits. */
function chunk(entries: Queued[]): Queued[][] {
  const chunks: Queued[][] = [];
  let current: Queued[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const size = JSON.stringify(entry.check).length;
    if (current.length > 0 && (current.length >= MAX_CHECKS_PER_REQUEST || bytes + size > MAX_CHUNK_BYTES)) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(entry);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function exchange(orgId: number, credentials: { url: string; secret: string }, entries: Queued[]): Promise<void> {
  const byHint = new Map<LocationHint, FleetCheck[]>();
  for (const entry of entries) {
    const checks = byHint.get(entry.hint) ?? [];
    checks.push(entry.check);
    byHint.set(entry.hint, checks);
  }
  const regions: FleetRegionRequest[] = [...byHint].map(([hint, checks]) => ({ hint, checks }));
  const timeoutMs = Math.max(...entries.map((e) => e.check.timeout_ms)) + REMOTE_SLACK_MS;

  const agents = new Map<number, ProbeAgentRecord>();
  for (const entry of entries) agents.set(entry.connection.agent.id, entry.connection.agent);

  let outcomes: Array<{ hint: LocationHint; outcome: FleetOutcome }>;
  try {
    const response = await callFleet({
      url: credentials.url,
      secret: credentials.secret,
      request: { v: FLEET_VERSION, id: newMessageId("f"), regions },
      timeoutMs,
    });
    outcomes = response.regions.flatMap((region) => region.outcomes.map((outcome) => ({ hint: region.hint, outcome })));
  } catch (error) {
    const reason = error instanceof Error ? error.message : "the fleet could not be called";
    console.warn(`Fleet call for org ${orgId} failed, checking locally: ${reason}`);
    for (const entry of entries) settleGone(entry, reason);
    noteHealth(agents.values(), false);
    return;
  }

  const waiting = new Map(entries.map((entry) => [entry.check.id, entry]));
  for (const { hint, outcome } of outcomes) {
    const entry = waiting.get(outcome.id);
    // An outcome under another region's hint answers a check that was not sent there.
    if (!entry || entry.hint !== hint) continue;
    waiting.delete(outcome.id);
    await settle(entry, outcome);
  }
  for (const entry of waiting.values()) settleGone(entry, "the fleet did not answer this check");
  noteHealth(agents.values(), true);
}

function takePending(entry: Queued): PendingAssignment | undefined {
  const pending = entry.connection.pending.get(entry.check.id);
  if (pending) entry.connection.pending.delete(entry.check.id);
  return pending;
}

function settleGone(entry: Queued, reason: string): void {
  takePending(entry)?.resolve({ kind: "gone", reason });
}

async function settle(entry: Queued, outcome: FleetOutcome): Promise<void> {
  const pending = takePending(entry);
  // Already timed out and checked locally, so writing it would duplicate a sample.
  if (!pending) return;

  if (outcome.kind === "reject") {
    pending.resolve({ kind: "reject", reason: outcome.reason });
    return;
  }

  // Checked against the assignment, not trusted: the Worker is told which check
  // it ran, and an answer for another tag or minute is never written down.
  if (outcome.monitor_tag !== pending.monitor_tag || outcome.ts !== pending.ts) {
    pending.resolve({ kind: "gone", reason: "the fleet answered a different assignment" });
    return;
  }
  const result = normaliseResult(outcome.result);
  if (!result) {
    pending.resolve({ kind: "gone", reason: "the fleet sent an unusable result" });
    return;
  }

  // The same rule as a probe socket: only a fire-and-forget sample is recorded
  // here, because an awaited one is written by the worker after the region's
  // agents are merged.
  const agent = entry.connection.agent;
  if (agent.region_id !== MERGED_REGION_ID && pending.recordsSample) {
    try {
      // Loaded on use: the response queue pulls Redis in, and a plan that only
      // awaits its sources never needs it.
      const { default: monitorResponseQueue } = await import("../../queues/monitorResponseQueue.js");
      await runWithOrg(agent.org_id, () =>
        monitorResponseQueue.push(pending.monitor_tag, pending.ts, result, agent.region_id),
      );
    } catch (error) {
      console.error(`Could not enqueue fleet result for ${pending.monitor_tag}:`, error);
    }
  }
  pending.resolve({ kind: "result", result });
}

/**
 * Records whether the Worker answered: on the row for the screen, and as the
 * `probe.offline` / `probe.connected` events a socket agent raises.
 *
 * A change of state is written at once; an unchanged one at most once a minute,
 * so a fleet checked every minute does not add a row update per check. The event
 * waits longer than the row, so one failed call pages nobody.
 */
function noteHealth(agents: Iterable<ProbeAgentRecord>, ok: boolean): void {
  const state = ok ? "CONNECTED" : "OFFLINE";
  const now = Date.now();
  for (const agent of agents) {
    const last = health.get(agent.id);
    const failingSince = ok ? null : (last?.failingSince ?? now);
    let offlineRaised = last?.offlineRaised ?? false;
    if (ok && offlineRaised) {
      offlineRaised = false;
      void raise(agent, "probe.connected");
    } else if (failingSince !== null && !offlineRaised && now - failingSince >= OFFLINE_EVENT_AFTER_MS) {
      offlineRaised = true;
      void raise(agent, "probe.offline", { silent_for_seconds: Math.floor((now - failingSince) / 1000) });
    }

    const write = !last || last.state !== state || now - last.wroteAt >= SEEN_WRITE_INTERVAL_MS;
    health.set(agent.id, { state, wroteAt: write ? now : last.wroteAt, failingSince, offlineRaised });
    if (!write) continue;

    const patch = ok ? { connection_state: state, last_seen_at: Math.floor(now / 1000) } : { connection_state: state };
    void runWithOrg(agent.org_id, () => db.setProbeAgentConnection(agent.id, patch)).catch((error) => {
      console.error(`Could not record fleet agent ${agent.id} state:`, error);
    });
  }
}

async function raise(
  agent: ProbeAgentRecord,
  type: "probe.connected" | "probe.offline",
  payload: Record<string, unknown> = {},
): Promise<void> {
  try {
    // Loaded on use, for the same reason as the response queue.
    const { emitProbeEvent } = await import("../session.js");
    await emitProbeEvent(agent, type, payload);
  } catch (error) {
    console.error(`Could not raise ${type} for fleet agent ${agent.id}:`, error);
  }
}

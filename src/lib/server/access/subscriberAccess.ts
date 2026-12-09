import { ComputeReaderAccess } from "./readerAccess.js";

/**
 * KENER-63. Subscribers are told what an anonymous reader may read, and nothing
 * more: a subscription is an address, not a viewer or a password grant, so an
 * email about a monitor only on private pages would hand its incident to anyone
 * who subscribed.
 *
 * Worked out as the anonymous reader even inside a request (an admin posting an
 * incident update runs as a reader who may read everything).
 */
export interface SubscriberAudience {
  /** Monitors on a private page and on no public page. */
  restrictedTags: ReadonlySet<string>;
  /** Every page that is not public. */
  privatePageIds: ReadonlySet<number>;
}

export async function GetSubscriberAudience(): Promise<SubscriberAudience> {
  const access = await ComputeReaderAccess(null);
  return { restrictedTags: access.restrictedTags, privatePageIds: access.closedPageIds };
}

/** The monitors of an event a subscriber may hear of. */
export async function MonitorsSubscribersMayRead<T extends { monitor_tag: string }>(monitors: T[]): Promise<T[]> {
  if (monitors.length === 0) return monitors;
  const { restrictedTags } = await GetSubscriberAudience();
  return restrictedTags.size === 0 ? monitors : monitors.filter((m) => !restrictedTags.has(m.monitor_tag));
}

/** Whether a subscriber may narrow a subscription to this page or monitor. */
export async function SubscriberMayScopeTo(scopeType: string, scopeId: string): Promise<boolean> {
  if (scopeType !== "PAGE" && scopeType !== "COMPONENT") return true;
  const audience = await GetSubscriberAudience();
  if (scopeType === "PAGE") return !audience.privatePageIds.has(Number(scopeId));
  return !audience.restrictedTags.has(scopeId);
}

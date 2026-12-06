import { ExportSubscribersCsv } from "$lib/server/subscribers/listing.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";
import type { SubscriptionMethodType } from "$lib/server/types/db.js";

interface Payload {
  search?: string;
  method_type?: SubscriptionMethodType;
  status?: string;
  source?: string;
}

/**
 * The whole subscriber list as a file, which is exactly what somebody holding a
 * stolen session would take first. Hence its own permission (`subscribers.export`,
 * administrators only), and an audit row on every call whether or not anything
 * was found. The row records the filter, not the addresses exported.
 */
export default {
  action: "exportSubscribers",
  audit: { targetType: "subscriber_export" },
  schema: (data): Payload => {
    const methodType = typeof data.method_type === "string" && data.method_type !== "" ? data.method_type : undefined;
    if (methodType !== undefined && !["email", "webhook", "sms"].includes(methodType)) {
      throw new ActionError(400, "Unknown channel");
    }
    return {
      search: typeof data.search === "string" ? data.search.slice(0, 200) : undefined,
      method_type: methodType as SubscriptionMethodType | undefined,
      status: typeof data.status === "string" && data.status !== "" && data.status !== "ALL" ? data.status : undefined,
      source: typeof data.source === "string" && data.source !== "" ? data.source : undefined,
    };
  },
  // A search term may be an address; the log records that one was used.
  auditPayload: (data, result) => {
    const outcome = (result ?? {}) as { count?: number };
    return {
      method_type: data.method_type,
      status: data.status,
      source: data.source,
      searched: Boolean(data.search),
      count: outcome.count,
    };
  },
  handler: async (filter) => {
    const result = await ExportSubscribersCsv(filter);
    return { filename: `subscribers-${new Date().toISOString().slice(0, 10)}.csv`, ...result };
  },
} satisfies ActionDefinition<Payload>;

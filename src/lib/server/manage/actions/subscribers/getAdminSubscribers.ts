import { ListSubscribers } from "$lib/server/subscribers/listing.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";
import type { SubscriptionMethodType } from "$lib/server/types/db.js";

interface Payload {
  page: number;
  limit: number;
  search?: string;
  method_type: SubscriptionMethodType;
  /** A method status, or "ALL". The list defaults to the active ones, as it always has. */
  status: string | undefined;
  source?: string;
}

const METHOD_TYPES = ["email", "webhook", "sms"];
const STATUSES = ["ACTIVE", "INACTIVE", "PENDING", "BOUNCED", "SUSPENDED"];

export default {
  action: "getAdminSubscribers",
  schema: (data): Payload => {
    const methodType = typeof data.method_type === "string" ? data.method_type : "email";
    if (!METHOD_TYPES.includes(methodType)) throw new ActionError(400, "Unknown channel");
    const status = typeof data.status === "string" && data.status !== "" ? data.status : "ACTIVE";
    if (status !== "ALL" && !STATUSES.includes(status)) throw new ActionError(400, "Unknown status");
    return {
      page: Math.max(1, parseInt(String(data.page)) || 1),
      limit: Math.min(200, Math.max(1, parseInt(String(data.limit)) || 10)),
      search: typeof data.search === "string" ? data.search.slice(0, 200) : undefined,
      method_type: methodType as SubscriptionMethodType,
      status: status === "ALL" ? undefined : status,
      source: typeof data.source === "string" && data.source !== "" ? data.source : undefined,
    };
  },
  // Only a refused read is audited, and a search term may be an address.
  auditPayload: (data) => ({ method_type: data.method_type, status: data.status, searched: Boolean(data.search) }),
  handler: async ({ page, limit, ...filter }) => await ListSubscribers(filter, page, limit),
} satisfies ActionDefinition<Payload>;

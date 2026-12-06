import {
  AdmitSubscriber,
  isLawfulBasis,
  type AdmitStatus,
  type LawfulBasis,
} from "$lib/server/subscribers/admission.js";
import { hashIdentifier } from "$lib/server/subscribers/identifiers.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  email: string;
  incidents: boolean;
  maintenances: boolean;
  lawful_basis?: LawfulBasis;
}

const REFUSED: Partial<Record<AdmitStatus, [number, string]>> = {
  invalid: [400, "Invalid email address"],
  suppressed: [409, "This address unsubscribed and cannot be added"],
  exists: [409, "This address is already a subscriber"],
};

/**
 * Adds one address. **An invitation by default**: the address is held until its
 * owner confirms, and receives nothing before. Adding it as active needs a
 * `lawful_basis`, which is stored with who added it and when. See
 * `subscribers/admission.ts`.
 */
export default {
  action: "adminAddSubscriber",
  audit: { targetType: "subscriber" },
  schema: (data): Payload => {
    const email = typeof data.email === "string" ? data.email.trim() : "";
    if (!email) throw new ActionError(400, "Email is required");
    if (data.lawful_basis !== undefined && data.lawful_basis !== null && data.lawful_basis !== "") {
      if (!isLawfulBasis(data.lawful_basis)) throw new ActionError(400, "Unknown lawful basis");
    }
    return {
      email,
      incidents: data.incidents === true,
      maintenances: data.maintenances === true,
      lawful_basis: isLawfulBasis(data.lawful_basis) ? data.lawful_basis : undefined,
    };
  },
  // The log names the subscriber by method id and a keyed hash, never by address.
  auditPayload: (data, result) => {
    const outcome = (result ?? {}) as { method_id?: number; status?: string };
    return {
      id: outcome.method_id,
      email_hash: hashIdentifier("audit-subscriber", String(data.email ?? "")),
      status: outcome.status,
      incidents: data.incidents === true,
      maintenances: data.maintenances === true,
      lawful_basis: typeof data.lawful_basis === "string" ? data.lawful_basis : undefined,
    };
  },
  handler: async (data, ctx) => {
    const result = await AdmitSubscriber(data.email, {
      incidents: data.incidents,
      maintenances: data.maintenances,
      lawful_basis: data.lawful_basis,
      added_by: ctx.user.email ?? String(ctx.user.id),
      source: "admin",
    });
    const refused = REFUSED[result.status];
    if (refused) throw new ActionError(refused[0], refused[1]);
    return { success: true, status: result.status, method_id: result.method_id };
  },
} satisfies ActionDefinition<Payload>;

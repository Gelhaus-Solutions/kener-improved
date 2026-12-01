import { GetPersonalData } from "$lib/server/privacy/personalData.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  email: string;
}

/**
 * I5. Everything the instance holds about one email address, across every
 * organisation. Superadmin only, like the rest of the instance console: one
 * person is one identity in every org, so no org's administrator may read it.
 * Audited, so a lookup leaves a record of who asked about whom.
 */
export default {
  action: "getPersonalData",
  permission: null,
  superadmin: true,
  schema: (data: Record<string, unknown>): Payload => {
    const email = typeof data.email === "string" ? data.email.trim() : "";
    if (!email || email.length > 320 || !email.includes("@"))
      throw new ActionError(400, "An email address is required");
    return { email };
  },
  handler: async (data: Payload) => await GetPersonalData(data.email),
} satisfies ActionDefinition<Payload>;

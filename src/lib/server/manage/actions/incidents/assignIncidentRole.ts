import { AssignIncidentRole, GetIncidentRoles, IncidentRoleError } from "$lib/server/incidents/roles.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition, ActionContext } from "../../types.js";

interface Payload {
  id?: number | string;
  role?: string;
  user_id?: number | string | null;
  note?: string | null;
}

/** KENER-80: hands an incident role to a member, or back to nobody with a null user. The assigner is the session. */
export default {
  action: "assignIncidentRole",
  audit: {
    targetType: "incident",
    snapshot: async (data) => (data.id ? await GetIncidentRoles(Number(data.id)) : undefined),
  },
  handler: async (data: Payload, ctx: ActionContext) => {
    const incidentId = Number(data.id);
    if (!Number.isInteger(incidentId) || incidentId <= 0) throw new ActionError(400, "An incident id is required");
    const userId =
      data.user_id === null || data.user_id === undefined || data.user_id === "" ? null : Number(data.user_id);
    if (userId !== null && (!Number.isInteger(userId) || userId <= 0))
      throw new ActionError(400, "user_id must be a user id or null");
    try {
      return await AssignIncidentRole({
        incidentId,
        role: String(data.role ?? ""),
        userId,
        assignedBy: ctx.user.id,
        note: typeof data.note === "string" ? data.note : null,
      });
    } catch (err) {
      if (err instanceof IncidentRoleError) throw new ActionError(err.status, err.message);
      throw err;
    }
  },
} satisfies ActionDefinition<Payload>;

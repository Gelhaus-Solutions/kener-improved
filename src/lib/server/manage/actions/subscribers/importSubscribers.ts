import {
  ImportSubscribers,
  isLawfulBasis,
  MAX_IMPORT_ROWS,
  parseEmailList,
  type LawfulBasis,
} from "$lib/server/subscribers/admission.js";
import { hashIdentifier } from "$lib/server/subscribers/identifiers.js";
import { ActionError } from "../../types.js";
import type { ActionDefinition } from "../../types.js";

interface Payload {
  emails: string[];
  incidents: boolean;
  maintenances: boolean;
  lawful_basis?: LawfulBasis;
}

/** A pasted list is a few kilobytes; a megabyte is somebody's whole database. */
const MAX_TEXT = 1_000_000;

/**
 * Bulk add, with the same rules as adding one: invitations by default, an active
 * add only under a stated lawful basis, anything that unsubscribed refused. The
 * answer says what happened to every address, so nobody is added or skipped
 * silently.
 */
export default {
  action: "importSubscribers",
  audit: { targetType: "subscriber_import" },
  schema: (data): Payload => {
    const text = typeof data.csv === "string" ? data.csv : "";
    if (text.length > MAX_TEXT) throw new ActionError(413, "The list is too large");
    const emails = Array.isArray(data.emails) ? data.emails.map((e) => String(e)) : parseEmailList(text);
    if (emails.length === 0) throw new ActionError(400, "No email addresses found");
    if (emails.length > MAX_IMPORT_ROWS) {
      throw new ActionError(400, `An import takes at most ${MAX_IMPORT_ROWS} addresses; this one has ${emails.length}`);
    }
    if (data.lawful_basis !== undefined && data.lawful_basis !== null && data.lawful_basis !== "") {
      if (!isLawfulBasis(data.lawful_basis)) throw new ActionError(400, "Unknown lawful basis");
    }
    return {
      emails,
      incidents: data.incidents !== false,
      maintenances: data.maintenances !== false,
      lawful_basis: isLawfulBasis(data.lawful_basis) ? data.lawful_basis : undefined,
    };
  },
  // Counts and one hash of the whole list, which shows a given file was imported
  // without the log holding a thousand addresses.
  auditPayload: (data, result) => {
    const summary = (result ?? {}) as { total?: number; counts?: Record<string, number> };
    const emails = Array.isArray(data.emails) ? data.emails.map((e) => String(e)).sort() : [];
    return {
      total: summary.total ?? emails.length,
      counts: summary.counts,
      list_hash: hashIdentifier("audit-import", emails.join("\n")),
      incidents: data.incidents === true,
      maintenances: data.maintenances === true,
      lawful_basis: typeof data.lawful_basis === "string" ? data.lawful_basis : undefined,
    };
  },
  handler: async (data, ctx) =>
    await ImportSubscribers(data.emails, {
      incidents: data.incidents,
      maintenances: data.maintenances,
      lawful_basis: data.lawful_basis,
      added_by: ctx.user.email ?? String(ctx.user.id),
      source: "import",
    }),
} satisfies ActionDefinition<Payload>;

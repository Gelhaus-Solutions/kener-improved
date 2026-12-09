import { GetUserPageScope } from "$lib/server/controllers/pageScopeController.js";
import { ActionError } from "../types.js";
import type { AnyActionDefinition } from "../types.js";
import { resolvedPermission } from "./authorize.js";

/** An action under one of these is refused to a limited caller unless it says which pages it writes. */
const MUST_DECLARE: ReadonlySet<string> = new Set([
  "pages.write",
  "monitors.write",
  "incidents.write",
  "maintenances.write",
  "alerts.write",
]);

/**
 * Who is writing, as the pipeline's context says it. A person is narrowed by their
 * roles; an API key has none. `actor` wins where the context has one.
 */
export type PageScopeContext = { actor: { type: "user" | "api_key"; id: number } } | { user: { id: number } };

/**
 * KENER-69. `authorize` has said the caller holds the permission; this says
 * whether they hold it for the pages this call writes to.
 *
 * Runs after validation, because it reads the payload, and before the audit
 * snapshot, so a refused call reads nothing about the page it named.
 */
export async function requirePageScope(
  action: string,
  def: AnyActionDefinition,
  data: unknown,
  ctx: PageScopeContext,
): Promise<void> {
  const caller = "actor" in ctx ? ctx.actor : { type: "user", id: ctx.user.id };
  // A key writes every page: `CreateNewAPIKey` and `RotateApiKey` refuse a
  // page-limited user any scope the limit would narrow.
  if (caller.type === "api_key") return;

  const permission = resolvedPermission(action, def);
  if (!permission) return;
  if (!def.pageTargets && !MUST_DECLARE.has(permission)) return;

  const scope = await GetUserPageScope(caller.id, permission);
  if (scope === null) return;

  const targets = def.pageTargets ? await def.pageTargets(data) : "ALL";
  if (targets === "ALL" || targets.some((id) => !scope.has(id))) {
    throw new ActionError(403, "This reaches beyond the status pages your role is limited to");
  }
}

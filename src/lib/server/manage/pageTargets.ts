import db from "$lib/server/db/db.js";

/**
 * The status pages a call writes to (KENER-69), for `ActionDefinition.pageTargets`.
 *
 * `"ALL"` means no page limit can cover the call: a page that does not exist
 * yet, or a reference that cannot be read for certain. An empty list means the
 * call writes to no page.
 */
export type PageTargets = number[] | "ALL";

/**
 * A page id from a payload. Strict on purpose: the check and the handler must
 * agree on which page is meant, and `Number([5])` or `Number("0x5")` would not.
 */
export function pageRef(value: unknown): PageTargets {
  if (typeof value === "number" && Number.isSafeInteger(value)) return [value];
  if (typeof value === "string" && /^\d+$/.test(value)) return [Number(value)];
  return "ALL";
}

/** The page a custom domain belongs to. */
export async function pageOfDomain(domainId: unknown): Promise<PageTargets> {
  const ref = pageRef(domainId);
  if (ref === "ALL") return "ALL";
  const domain = await db.getPageDomainById(ref[0]);
  return domain ? [domain.page_id] : "ALL";
}

/**
 * The page a stored SLO target is published on, if it is a page target. Monitor
 * and category targets name no page, and neither does a missing one.
 */
export async function pagesOfSlaTarget(targetId: unknown): Promise<PageTargets> {
  const id = Number(targetId);
  if (!Number.isFinite(id) || id <= 0) return [];
  const target = await db.getSlaTargetById(id);
  return target?.scope_type === "PAGE" ? pageRef(target.scope_ref) : [];
}

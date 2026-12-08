import { ParseAllowlist, type Allowlist } from "../http/adminAllowlist.js";

/**
 * KENER-63. Who may open a status page, decided from the page row and what the
 * request carries. No database and no cookies in here: `readerAccess.ts` gathers
 * the reader, this decides.
 *
 * - PUBLIC: anyone.
 * - PASSWORD: a browser the page password unlocked, while that password has not
 *   expired and has not been changed since.
 * - VIEWERS: a signed-in viewer granted the page.
 *
 * On any page that is not public, an address on the page's allowlist and a
 * viewer granted the page also get in, and so does an admin of the org.
 */

export const PAGE_VISIBILITIES = ["PUBLIC", "PASSWORD", "VIEWERS"] as const;
export type PageVisibility = (typeof PAGE_VISIBILITIES)[number];

export function IsPageVisibility(value: unknown): value is PageVisibility {
  return typeof value === "string" && (PAGE_VISIBILITIES as readonly string[]).includes(value);
}

/**
 * The column as read. Null and empty are the column default; any other value
 * nobody wrote on purpose is treated as the strictest setting, so a typo in a
 * direct database edit closes a page rather than opening it.
 */
export function PageVisibilityOf(raw: string | null | undefined): PageVisibility {
  if (raw === null || raw === undefined || raw === "") return "PUBLIC";
  return IsPageVisibility(raw) ? raw : "VIEWERS";
}

export interface PageGate {
  id: number;
  visibility: string | null;
  has_access_password: boolean;
  access_password_expires_at: number | null;
  access_epoch: number | null;
  access_cidrs: string | null;
}

export interface Reader {
  /** Signed in to the dashboard of this org with `monitors.read`. */
  isAdmin: boolean;
  /** The pages granted to the signed-in viewer, empty without one. */
  viewerPageIds: ReadonlySet<number>;
  /** Page id to the access epoch the browser's password grant for it carries. */
  unlocked: ReadonlyMap<number, number>;
  address: string | null;
  /** UTC seconds. */
  now: number;
}

export type PageDecision = { open: true } | { open: false; via: "password" | "viewer" };

const allowlists = new Map<string, Allowlist>();

function allowlistFor(raw: string): Allowlist {
  let list = allowlists.get(raw);
  if (!list) {
    if (allowlists.size > 500) allowlists.clear();
    list = ParseAllowlist(raw);
    allowlists.set(raw, list);
  }
  return list;
}

export function AddressOnPageAllowlist(cidrs: string | null, address: string | null): boolean {
  if (!cidrs || cidrs.trim() === "") return false;
  return allowlistFor(cidrs).allows(address);
}

/** The entries of a page allowlist that are not an address or a range. */
export function InvalidAllowlistEntries(cidrs: string): string[] {
  return ParseAllowlist(cidrs).invalid;
}

/** Whether the page password can unlock anything right now. */
export function PasswordIsLive(page: PageGate, now: number): boolean {
  if (!page.has_access_password) return false;
  return page.access_password_expires_at === null || page.access_password_expires_at > now;
}

export function DecidePageAccess(page: PageGate, reader: Reader): PageDecision {
  const visibility = PageVisibilityOf(page.visibility);
  if (visibility === "PUBLIC") return { open: true };
  if (reader.isAdmin) return { open: true };
  if (reader.viewerPageIds.has(page.id)) return { open: true };
  if (AddressOnPageAllowlist(page.access_cidrs, reader.address)) return { open: true };
  if (visibility === "PASSWORD") {
    const grant = reader.unlocked.get(page.id);
    if (grant !== undefined && grant === (page.access_epoch ?? 0) && PasswordIsLive(page, reader.now)) {
      return { open: true };
    }
    return { open: false, via: "password" };
  }
  return { open: false, via: "viewer" };
}

/**
 * The monitors this reader may not read anywhere: each sits on at least one page
 * closed to the reader and on no page open to it. A monitor on no page at all is
 * not in here; it stays as public as it was before private pages existed.
 */
export function RestrictedMonitorTags(
  memberships: ReadonlyArray<{ page_id: number; monitor_tag: string }>,
  closedPageIds: ReadonlySet<number>,
): Set<string> {
  const onClosed = new Set<string>();
  const onOpen = new Set<string>();
  for (const { page_id, monitor_tag } of memberships) {
    (closedPageIds.has(page_id) ? onClosed : onOpen).add(monitor_tag);
  }
  for (const tag of onOpen) onClosed.delete(tag);
  return onClosed;
}

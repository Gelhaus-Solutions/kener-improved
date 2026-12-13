import net from "node:net";
import type { Handle, RequestEvent } from "@sveltejs/kit";

/**
 * A6. `KENER_ADMIN_ALLOWLIST`: the addresses and CIDR ranges, IPv4 or IPv6,
 * that may reach the dashboard and the sign-in pages. Unset, everyone may.
 *
 * The address is SvelteKit's `getClientAddress()`, which trusts no forwarded
 * header unless `ADDRESS_HEADER` and `XFF_DEPTH` say so, so behind a reverse
 * proxy those must be set or every request looks like the proxy. Configured in
 * the environment only: a wrong value is fixed where it was made, and no admin
 * setting can lock its own author out.
 */

export interface Allowlist {
  allows(address: string | null): boolean;
  /** Entries that were not an address or a range, and so allow nothing. */
  invalid: string[];
}

export function ParseAllowlist(raw: string): Allowlist {
  const list = new net.BlockList();
  const invalid: string[] = [];
  for (const entry of raw.split(/[\s,]+/).filter(Boolean)) {
    const [address, prefix, extra] = entry.split("/");
    const family = net.isIP(address);
    const bits = prefix === undefined ? null : Number(prefix);
    const max = family === 4 ? 32 : 128;
    if (
      family === 0 ||
      extra !== undefined ||
      (bits !== null && !(Number.isInteger(bits) && bits >= 0 && bits <= max))
    ) {
      invalid.push(entry);
      continue;
    }
    const type = family === 4 ? "ipv4" : "ipv6";
    if (bits === null) list.addAddress(address, type);
    else list.addSubnet(address, bits, type);
  }
  return {
    invalid,
    allows(address) {
      if (!address) return false;
      const family = net.isIP(address);
      if (family === 0) return false;
      return list.check(address, family === 4 ? "ipv4" : "ipv6");
    },
  };
}

let cached: { raw: string; allowlist: Allowlist } | null = null;

/** Null while the variable is unset or blank. */
function currentAllowlist(): Allowlist | null {
  const raw = (process.env.KENER_ADMIN_ALLOWLIST ?? "").trim();
  if (raw === "") return null;
  if (cached?.raw !== raw) {
    cached = { raw, allowlist: ParseAllowlist(raw) };
    if (cached.allowlist.invalid.length > 0) {
      console.error(`KENER_ADMIN_ALLOWLIST: ignored ${cached.allowlist.invalid.join(", ")}, not an address or range`);
    }
  }
  return cached.allowlist;
}

/** The dashboard, its API and the sign-in pages, by route group, so the base path and an org prefix do not matter. */
export function IsAdminRoute(routeId: string | null): boolean {
  return !!routeId && (routeId.startsWith("/(manage)/") || routeId.startsWith("/(account)/"));
}

function clientAddress(event: RequestEvent): string | null {
  try {
    return event.getClientAddress();
  } catch {
    return null;
  }
}

export const adminAllowlistHandle: Handle = async ({ event, resolve }) => {
  const allowlist = currentAllowlist();
  if (allowlist && IsAdminRoute(event.route.id) && !allowlist.allows(clientAddress(event))) {
    return new Response("Forbidden", { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  return resolve(event);
};

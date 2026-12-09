import net from "node:net";
import crypto from "node:crypto";
import { checkInboundRateLimit } from "../inbound/rateLimit.js";

/**
 * KENER-63. The limits on the page password and the viewer code.
 *
 * Keyed on the client's network rather than its exact address: one host is
 * routed a whole IPv6 /64 and can send every try from a new address in it. A
 * page also has a ceiling across all networks, for an attacker holding many.
 * When Redis cannot be reached every limit refuses: a sign-in without a limit
 * is a guessing window.
 */

export const SIGNIN_WINDOW_SECONDS = 15 * 60;
/** Password tries per page and network, code requests and code tries per network. */
export const SIGNIN_TRIES_PER_NETWORK = 10;
/** Password tries per page from every network together. */
export const PAGE_UNLOCKS_PER_WINDOW = 100;
/** Codes emailed to one address at one network's request. */
export const CODES_PER_EMAIL_AND_NETWORK = 3;
/**
 * Codes emailed to one address from every network together. Above the
 * per-network count, so one network cannot keep the viewer from getting a code;
 * bounded, because each code is 5 more tries at guessing it.
 */
export const CODES_PER_EMAIL = 10;

function ipv6Groups(address: string): number[] | null {
  let text = address.split("%")[0];
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (net.isIPv4(tail)) {
    const [a, b, c, d] = tail.split(".").map(Number);
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : null;
  const groups = rest === null ? head : [...head, ...Array(8 - head.length - rest.length).fill("0"), ...rest];
  if (groups.length !== 8) return null;
  return groups.map((group) => parseInt(group, 16));
}

/** The network a limit counts: an IPv4 address as it is, an IPv6 address cut to its /64. */
export function AddressNetwork(address: string | null): string {
  if (!address) return "unknown";
  if (net.isIPv4(address)) return address;
  if (!net.isIPv6(address.split("%")[0])) return address;
  const groups = ipv6Groups(address);
  if (!groups) return address;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
}

/** A key for an email address that keeps the address itself out of Redis. */
export function EmailLimitKey(email: string): string {
  return crypto
    .createHmac("sha256", process.env.KENER_SECRET_KEY || "kener-dummy-secret")
    .update(`signin-email:${email}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * Counts one try against each limit in turn and answers whether all of them
 * allow it. A refused limit stops the count: the limits after it are not spent.
 */
export async function WithinSigninLimits(
  limits: ReadonlyArray<{ key: string; limit: number }>,
  now: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  for (const { key, limit } of limits) {
    const verdict = await checkInboundRateLimit(key, now, limit, SIGNIN_WINDOW_SECONDS, "refuse");
    if (!verdict.allowed) return false;
  }
  return true;
}

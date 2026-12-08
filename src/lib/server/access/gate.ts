import { error } from "@sveltejs/kit";

/** KENER-63. What a closed page's 401 tells the error page about the way in. */
export interface GateInfo {
  via: "password" | "viewer";
  /** Null when the route is a monitor only on closed pages. */
  pagePath: string | null;
  pageTitle: string | null;
}

/**
 * Called first in the load of every public page route: answers 401 when
 * `readerAccessHandle` found the page or monitor closed to this reader, before
 * the load has read anything.
 */
export function ThrowIfGated(locals: App.Locals): void {
  const gate = locals.readerGate;
  if (gate) throw error(401, { message: "Sign in to view this page", gate });
}

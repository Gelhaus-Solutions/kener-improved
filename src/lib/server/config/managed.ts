import db from "$lib/server/db/db";
import { ActionError } from "$lib/server/manage/types";

/** The only owner besides the dashboard (KENER-97): a monitor or page declared in a configuration file. */
export const MANAGED_BY_CONFIG = "config";

const HASH = /^[0-9a-f]{64}$/;

export interface ManagedChange {
  managed_by: string | null;
  config_hash: string | null;
}

/**
 * Reads `managed_by` and `config_hash` off an API body. `undefined` means the body says nothing about
 * ownership; `null` releases the resource to the dashboard; `config` takes it, with the hash of what was declared.
 */
export function parseManagedChange(body: {
  managed_by?: unknown;
  config_hash?: unknown;
}): { change: ManagedChange | undefined } | { error: string } {
  const { managed_by: owner, config_hash: hash } = body;
  if (owner === undefined) {
    return hash === undefined ? { change: undefined } : { error: "config_hash needs managed_by" };
  }
  if (owner === null) return { change: { managed_by: null, config_hash: null } };
  if (owner !== MANAGED_BY_CONFIG) return { error: `managed_by must be '${MANAGED_BY_CONFIG}' or null` };
  if (typeof hash !== "string" || !HASH.test(hash)) {
    return { error: "config_hash must be the 64 hex characters of a SHA-256 when managed_by is set" };
  }
  return { change: { managed_by: owner, config_hash: hash } };
}

const managedMessage = (kind: string, name: string) =>
  `The ${kind} '${name}' is defined in a configuration file and cannot be changed here. Change the file and apply it.`;

/** Refuses a dashboard change to a monitor a configuration file declares. 409, so the dashboard shows the message. */
export async function AssertMonitorNotManaged(tag: unknown, id?: unknown): Promise<void> {
  const monitor = typeof tag === "string" && tag ? await db.getMonitorByTag(tag) : undefined;
  const byId = !monitor && id ? (await db.getMonitors({ id: Number(id) }))[0] : undefined;
  const found = monitor ?? byId;
  if (found?.managed_by === MANAGED_BY_CONFIG) throw new ActionError(409, managedMessage("monitor", found.tag));
}

/** As `AssertMonitorNotManaged`, for a page by id. */
export async function AssertPageNotManaged(id: unknown): Promise<void> {
  const page = id ? await db.getPageById(Number(id)) : undefined;
  if (page?.managed_by === MANAGED_BY_CONFIG) {
    throw new ActionError(409, managedMessage("page", page.page_path || "home"));
  }
}

/** Refuses a change that reaches every monitor in a category when any of them is declared by a file. */
export async function AssertCategoryNotManaged(categoryName: unknown): Promise<void> {
  if (typeof categoryName !== "string" || !categoryName) return;
  const held = await db.getMonitors({ category_name: categoryName });
  const managed = held.find((m) => m.managed_by === MANAGED_BY_CONFIG);
  if (managed) throw new ActionError(409, managedMessage("monitor", managed.tag));
}

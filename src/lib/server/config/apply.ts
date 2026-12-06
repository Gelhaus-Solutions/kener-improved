import type { ConfigClient } from "./client.js";
import type { Plan, PlanItem } from "./plan.js";

export interface ApplyResult {
  done: PlanItem[];
  failed?: { item: PlanItem; message: string };
  /** Items not tried because an earlier one failed. */
  skipped: PlanItem[];
}

async function run(item: PlanItem, client: ConfigClient): Promise<void> {
  const body = item.body ?? {};
  const page = item.kind === "page";
  switch (item.action) {
    case "create":
      return page ? client.createPage(body) : client.createMonitor(body);
    case "adopt":
    case "update":
    case "release":
      return page ? client.updatePage(item.key, body) : client.updateMonitor(item.key, body);
    case "delete":
      return page ? client.deletePage(item.key) : client.deleteMonitor(item.key);
    default:
      return;
  }
}

/**
 * Sends a plan in its order and stops at the first failure: a group is only valid once its members exist, so going
 * on past an error would pile failures on a cause. The same call is safe to repeat; what was done is a no-op next time.
 */
export async function applyPlan(
  plan: Plan,
  client: ConfigClient,
  onStep?: (item: PlanItem) => void,
): Promise<ApplyResult> {
  const todo = plan.items.filter((i) => i.action !== "noop" && i.action !== "keep");
  const done: PlanItem[] = [];
  for (let i = 0; i < todo.length; i++) {
    try {
      await run(todo[i], client);
    } catch (error) {
      return { done, failed: { item: todo[i], message: (error as Error).message }, skipped: todo.slice(i + 1) };
    }
    done.push(todo[i]);
    onStep?.(todo[i]);
  }
  return { done, skipped: [] };
}

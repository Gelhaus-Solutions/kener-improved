import { Queue, Worker, Job, type JobSchedulerTemplateOptions } from "bullmq";
import q from "../queues/q.js";
import db from "../db/db.js";
import { runWithOrg } from "../db/orgContext.js";
import { pollDueUpstreamProviders } from "../upstream/poll.js";

/**
 * KENER-73 (B8). Polls the upstream status feeds every five minutes, at an odd
 * minute so this instance is not one more client arriving on the hour.
 */

const QUEUE_NAME = "upstreamQueue";
const POLL_JOB = "upstreamPoll";

let upstreamQueue: Queue | null = null;
let worker: Worker | null = null;

const getQueue = () => {
  if (!upstreamQueue) upstreamQueue = q.createQueue(QUEUE_NAME);
  return upstreamQueue;
};

export async function runUpstreamPass(): Promise<void> {
  for (const orgId of await db.getActiveOrgIds()) {
    try {
      await runWithOrg(orgId, () => pollDueUpstreamProviders());
    } catch (error) {
      console.error(`Upstream poll failed for org ${orgId}:`, error);
    }
  }
}

const addWorker = () => {
  if (worker) return worker;
  // One at a time: this shares the worker connection pool with the monitor checks.
  worker = q.createWorker(getQueue(), async (_job: Job) => await runUpstreamPass(), { concurrency: 1 });
  worker.on("failed", (_job: Job | undefined, error: Error) => {
    console.error("Upstream scheduler failed:", error);
  });
  return worker;
};

export const start = async (options?: JobSchedulerTemplateOptions) => {
  const opts: JobSchedulerTemplateOptions = { ...(options ?? {}) };
  opts.removeOnComplete = { age: 3600, count: 50 };
  opts.removeOnFail = { age: 24 * 3600, count: 200 };

  const queue = getQueue();
  addWorker();
  await queue.upsertJobScheduler(`${POLL_JOB}_5m`, { pattern: "2-59/5 * * * *" }, { name: POLL_JOB, opts });
  console.log("Upstream status scheduler started (every five minutes)");
};

export const shutdown = async () => {
  if (worker) {
    await worker.close();
    worker = null;
  }
};

export default { start, shutdown, runUpstreamPass };

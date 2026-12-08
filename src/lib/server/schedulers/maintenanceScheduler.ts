import { runWithOrg } from "../db/orgContext.js";
import { Queue, Worker, Job, type JobSchedulerTemplateOptions } from "bullmq";
import q from "../queues/q.js";
import db from "../db/db.js";
import type { MaintenanceRecord } from "../types/db.js";
import { CreateMaintenanceEventWithNotification } from "../controllers/maintenanceController.js";
import { getOccurrences } from "../../maintenanceOccurrences.js";
import { eventWindowSeconds, resolveLeadTimes, type LeadTimeSettings } from "../../maintenanceLeadTimes.js";
import { GetAllSiteData } from "../controllers/controller.js";
import seedSiteData from "../db/seedSiteData.js";

let maintenanceSchedulerQueue: Queue | null = null;
let worker: Worker | null = null;
const queueName = "maintenanceSchedulerQueue";
const jobNamePrefix = "maintenanceSchedulerJob";

const getQueue = () => {
  if (!maintenanceSchedulerQueue) {
    maintenanceSchedulerQueue = q.createQueue(queueName);
  }
  return maintenanceSchedulerQueue;
};

/**
 * Generate maintenance events from the RRULE for the next 7 days, or further when a reminder lead time is longer
 * All dates are stored in UTC
 */
const generateEventsForMaintenance = async (
  maintenance: MaintenanceRecord,
  settings: LeadTimeSettings,
): Promise<number> => {
  let eventsCreated = 0;

  // Skip one-time maintenances (COUNT=1) - they're handled at creation time
  if (maintenance.rrule.includes("COUNT=1")) {
    return eventsCreated;
  }

  // Define the window to generate events
  const now = new Date();
  const leads = resolveLeadTimes(maintenance.reminder_lead_times, settings);
  const windowEnd = new Date(now.getTime() + eventWindowSeconds(leads) * 1000);

  try {
    // Get all occurrences in the window
    const occurrences = getOccurrences(maintenance, now, { to: windowEnd });

    // Get existing events to avoid duplicates
    const existingEvents = await db.getMaintenanceEventsByMaintenanceId(maintenance.id);
    const existingStartTimes = new Set(existingEvents.map((e) => e.start_date_time));

    // Create events for each occurrence that doesn't exist
    for (const occurrence of occurrences) {
      const eventStart = Math.floor(occurrence.getTime() / 1000);
      const eventEnd = eventStart + maintenance.duration_seconds;

      // Check if event already exists for this start time
      if (!existingStartTimes.has(eventStart)) {
        await CreateMaintenanceEventWithNotification(
          maintenance.id,
          eventStart,
          eventEnd,
          maintenance.title,
          maintenance.description || null,
        );
        eventsCreated++;
        console.log(
          `Created maintenance event for "${maintenance.title}" at ${new Date(eventStart * 1000).toISOString()}`,
        );
      }
    }
  } catch (err) {
    console.error(`Error generating maintenance events for maintenance ${maintenance.id}:`, err);
  }

  return eventsCreated;
};

/**
 * Process all active recurring maintenances and generate their upcoming events
 */
const processAllMaintenances = async (): Promise<{ total: number; eventsCreated: number }> => {
  let totalProcessed = 0;
  let totalEventsCreated = 0;

  try {
    // Get all active maintenances. Unscoped on purpose: the caller has already
    // entered one org's context, so this returns that org's maintenances.
    const maintenances = await db.getMaintenancesPaginated(1, 1000, { status: "ACTIVE" });
    const settings =
      (await GetAllSiteData()).globalMaintenanceNotificationSettings ||
      seedSiteData.globalMaintenanceNotificationSettings;

    for (const maintenance of maintenances) {
      // Skip one-time maintenances
      if (maintenance.rrule.includes("COUNT=1")) {
        continue;
      }

      const eventsCreated = await generateEventsForMaintenance(maintenance, settings);
      totalEventsCreated += eventsCreated;
      totalProcessed++;
    }
  } catch (err) {
    console.error("Error processing maintenances for event generation:", err);
  }

  return { total: totalProcessed, eventsCreated: totalEventsCreated };
};

const addWorker = () => {
  if (worker) return worker;

  worker = q.createWorker(getQueue(), async (job: Job) => {
    console.log("Running maintenance event scheduler...");

    // I3d: cross-tenant, so a loop over orgs rather than one sweep.
    //
    // Generating a maintenance event writes into `maintenances_events` and emits
    // onto the bus, and both need to know whose maintenance it is. Running the
    // whole sweep unscoped would produce events with no owning org.
    const orgIds = await db.getActiveOrgIds();
    const result = { total: 0, eventsCreated: 0 };

    for (const orgId of orgIds) {
      // One tenant's bad recurrence rule must not stop every other tenant's
      // maintenances from being scheduled.
      try {
        const perOrg = await runWithOrg(orgId, () => processAllMaintenances());
        result.total += perOrg.total;
        result.eventsCreated += perOrg.eventsCreated;
      } catch (error) {
        console.error(`Maintenance scheduler failed for org ${orgId}:`, error);
      }
    }

    console.log(
      `Maintenance scheduler completed. Processed ${result.total} maintenances, created ${result.eventsCreated} events.`,
    );
    return result;
  });

  worker.on("completed", (job: Job, returnvalue: { total: number; eventsCreated: number }) => {
    if (returnvalue.eventsCreated > 0) {
      console.log(`Maintenance scheduler: Created ${returnvalue.eventsCreated} new events.`);
    }
  });

  worker.on("failed", (job: Job | undefined, err: Error) => {
    console.error("Maintenance scheduler failed:", err);
  });

  return worker;
};

/**
 * Start the maintenance scheduler
 * Runs every hour to generate upcoming events
 */
export const start = async (options?: JobSchedulerTemplateOptions) => {
  if (!options) {
    options = {};
  }
  options.removeOnComplete = {
    age: 300, // keep up to 5 minutes
    count: 100, // keep up to 100 jobs
  };
  options.removeOnFail = {
    age: 24 * 3600, // keep up to 24 hours
  };
  const queue = getQueue();
  addWorker();

  // Run every hour (3600000 milliseconds)
  await queue.upsertJobScheduler(
    jobNamePrefix + "_hourly",
    {
      every: 3600000, // 1 hour in milliseconds
      immediately: true,
    },
    {
      opts: options,
    },
  );

  console.log("Maintenance event scheduler started (runs every hour)");
};

/**
 * Graceful shutdown
 */
const shutdown = async () => {
  if (worker) {
    await worker.close();
    worker = null;
  }
};

export default {
  start,
  shutdown,
};

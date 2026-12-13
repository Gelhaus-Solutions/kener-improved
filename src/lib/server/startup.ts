import figlet from "figlet";
import version from "../version.js";
import mainScheduler from "./schedulers/appScheduler.js";
import maintenanceScheduler from "./schedulers/maintenanceScheduler.js";
import dailyCleanupScheduler from "./schedulers/dailyCleanup.js";
import rollupScheduler from "./schedulers/rollupScheduler.js";
import slaScheduler from "./schedulers/slaScheduler.js";
import certificateScheduler from "./schedulers/certificateScheduler.js";
import reportScheduler from "./schedulers/reportScheduler.js";
import upstreamScheduler from "./schedulers/upstreamScheduler.js";
import eventRelayQueue from "./queues/eventRelayQueue.js";
import backfillQueue from "./queues/backfillQueue.js";
import { registerAllConsumers } from "./events/consumers/index.js";
import { InstallEnvProxy } from "./proxy.js";
import { InvalidateAllSiteDataCaches } from "./cache/siteDataCache.js";
import db from "./db/db.js";
import { runAcrossOrgs } from "./db/orgContext.js";
import probeWsServer from "./probes/wsServer.js";
import { SecretKeyWarning } from "./controllers/commonController.js";
import { GetInstanceRole } from "./standby/config.js";
import standbyPuller from "./standby/pull.js";

process.env.TZ = "UTC";

async function Startup(): Promise<void> {
  // After dotenv: main.ts calls dotenv.config() in its body, which runs after static imports,
  // so this cannot be module top-level. Covers fetch (triggers, Resend, OIDC) and the global agents.
  InstallEnvProxy();
  // First, so an unknown KENER_ROLE stops the process before anything starts.
  const role = GetInstanceRole();
  const secretKeyWarning = SecretKeyWarning();
  if (secretKeyWarning) console.warn(secretKeyWarning);
  // Seeds insert missing site_data keys through knex, with no way to reach the
  // cache. main.ts runs them just before this, so drop the cache once on boot;
  // otherwise a warm Redis could mask a newly seeded key for the whole TTL.
  //
  // Every org, not just the default one. This used to call the single-org
  // invalidation with no org context, which resolves to org 1 - so on a
  // multi-tenant instance the boot drop covered one tenant and left every other
  // reading a pre-migration cache that outlives the restart by 300 seconds.
  await runAcrossOrgs(async () => {
    const orgs = await db.getAllOrgs();
    await InvalidateAllSiteDataCaches(orgs.map((o) => o.id));
  });

  if (role === "standby") {
    // Nothing that checks, schedules, notifies or listens for probes: the primary
    // does all of it, and a standby that did too would alert twice.
    await standbyPuller.start();
  } else {
    await startPrimaryWork();
  }

  const runtimeVersion = version();

  figlet("Kener v" + runtimeVersion, function (err, data) {
    if (err) {
      console.log("Something went wrong...");
      return;
    }
    console.log(data);
    console.log(`Kener version ${runtimeVersion} is running${role === "standby" ? " as a standby" : ""}!`);
  });
}

async function startPrimaryWork(): Promise<void> {
  await mainScheduler.start();
  await maintenanceScheduler.start();
  await dailyCleanupScheduler.start();
  // F6b. Scheduler process only, like the relay and the backfill queue: it reads
  // and writes the largest table in the schema, and the web process must never
  // be the thing doing that.
  await rollupScheduler.start();
  // F1a. Scheduler process only, like the rollups it reads: it recomputes every
  // SLO target every five minutes, and the web process must never be doing that
  // on a page load.
  await slaScheduler.start();
  await certificateScheduler.start();
  // F4. Scheduler process only, like the rollups and the SLO evaluations it
  // renders from: the hourly tick enqueues due schedules and sweeps expired
  // artifacts, and neither is work the web process should duplicate.
  await reportScheduler.start();
  // KENER-73. Scheduler process only: it fetches other people's status pages.
  await upstreamScheduler.start();
  // Consumers must be registered before the relay starts, or the first pass
  // publishes events with no delivery rows and they are never reconsidered.
  // What each one is allowed to do is not decided here: it is read per event
  // from `site_data.eventBusConsumers`, so an operator can pull a consumer back
  // to shadow without a deploy. See events/consumerModes.ts.
  registerAllConsumers();

  // Last of the schedulers, and only in this process: the relay and its dispatch
  // worker belong together, and the web process must never become one.
  await eventRelayQueue.start();

  // C7. In this process for the same reason the relay is: writing a hundred
  // thousand `monitoring_data` rows is scheduler work, and the web process must
  // never be the thing doing it.
  await backfillQueue.start();

  // B1c. In this process and not the web one, because an assignment comes from
  // the monitor-execute worker and a result has to reach `monitorResponseQueue`
  // - and under `npm run dev` the web process has neither. Off unless
  // `KENER_PROBE_WS_PORT` is set, so an instance that does not use probes opens
  // no new listener.
  await probeWsServer.start();
}

// Call Startup() when run directly (works with both tsx and vite-node)
const isMainModule = process.argv[1]?.includes("startup") || process.argv[1]?.includes("vite-node");

if (isMainModule) {
  Startup();
}

export default Startup;

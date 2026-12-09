import dotenv from "dotenv";
dotenv.config();

import express from "express";
import Startup from "../src/lib/server/startup.ts";
import shutdownSchedulers from "../src/lib/server/schedulers/shutdown.ts";
import shutdownQueues from "../src/lib/server/queues/shutdown.ts";
import dbInstance from "../src/lib/server/db/db.ts";
import { redisConnection } from "../src/lib/server/redisConnector.ts";
import { GetInstanceHealth } from "../src/lib/server/standby/health.ts";
import { MetricsResponse } from "../src/lib/server/metrics/endpoint.ts";
import { defaultMetricsSources } from "../src/lib/server/metrics/sources.ts";
import knex from "knex";
import knexOb from "../knexfile.js";
import { appKnexConfig, applyDatabaseRoles } from "../src/lib/server/db/rowLevelSecurity.ts";

const PORT = process.env.PORT || 3000;
const base = process.env.KENER_BASE_PATH || "";

async function start() {
  // Dynamic import so BODY_SIZE_LIMIT from .env is available
  // before the handler reads it at module top-level
  // Through a variable: tsc would resolve adapter-node's output, which a checkout has only after a
  // build, so `npm run check` failed before one.
  const handlerModule = "../build/handler.js";
  const { handler } = await import(handlerModule);

  const app: any = express();
  const db = knex(knexOb);

  // Caps a health probe at 2s so a wedged dependency can not hang the
  // endpoint. A probe is healthy unless it throws, times out, or resolves false.
  const probe = async (check: () => Promise<unknown>): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        check(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("health probe timeout")), 2000);
        }),
      ]);
      return result !== false;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  const dependencies = () =>
    Promise.all([
      probe(() => dbInstance.ping()),
      // Guard on status before PING: the shared ioredis client has
      // maxRetriesPerRequest null, so commands sent while disconnected would
      // queue forever and accumulate across healthcheck polls
      probe(async () => {
        const redis = redisConnection();
        if (redis.status !== "ready") return false;
        return await redis.ping();
      }),
    ]);

  // Reports component health. Always 200 so healthcheck-driven restarters do
  // not bounce the app while a dependency is down (a restart can not fix a
  // dead database); pass ?strict=1 to get 503 when any component is down.
  app.get(base + "/healthcheck", async (req: any, res: any) => {
    const [dbOk, redisOk] = await dependencies();
    const healthy = dbOk && redisOk;
    const strict = req.query.strict === "1";
    res.status(strict && !healthy ? 503 : 200).json({
      status: healthy ? "ok" : "degraded",
      db: dbOk,
      redis: redisOk,
    });
  });

  // The instance's role and, on a standby, how current its data is (docs: setup/standby).
  // ?strict=1 answers 503 while a standby's data is stale, for a failover probe.
  app.get(base + "/healthcheck/instance", async (req: any, res: any) => {
    const health = await GetInstanceHealth();
    res.status(req.query.strict === "1" && !health.ok ? 503 : 200).json(health);
  });

  // I2o. Liveness: the process answers. Readiness: its database and Redis answer too.
  app.get(base + "/healthz", (req: any, res: any) => res.json({ status: "ok" }));
  app.get(base + "/readyz", async (req: any, res: any) => {
    const [dbOk, redisOk] = await dependencies();
    res
      .status(dbOk && redisOk ? 200 : 503)
      .json({ status: dbOk && redisOk ? "ok" : "unavailable", db: dbOk, redis: redisOk });
  });

  // I2o. Prometheus metrics, only while KENER_METRICS_TOKEN is set (docs: setup/environment-variables).
  app.get(base + "/metrics", async (req: any, res: any) => {
    const answer = await MetricsResponse(req.headers.authorization, defaultMetricsSources);
    res
      .status(answer.status)
      .set({ "Content-Type": answer.contentType, ...answer.headers })
      .send(answer.body);
  });

  app.use(handler);

  //migrations
  async function runMigrations() {
    try {
      // Rename old .js migration entries to .ts in the knex_migrations table
      // so Knex can find the renamed files on disk
      const hasTable = await db.schema.hasTable("knex_migrations");
      if (hasTable) {
        const oldJsMigrations = await db("knex_migrations").where("name", "like", "%.js");
        for (const row of oldJsMigrations) {
          const newName = row.name.replace(/\.js$/, ".ts");
          await db("knex_migrations").where("id", row.id).update({ name: newName });
          console.log(`Renamed migration record: ${row.name} -> ${newName}`);
        }
      }

      console.log("Running migrations...");
      await db.migrate.latest(); // Runs migrations to the latest state
      console.log("Migrations completed successfully!");
    } catch (err) {
      // Fatal, deliberately. This used to log and carry on, which meant a failed
      // migration produced a running instance on a half-migrated schema: the new
      // release appears to deploy fine, the feature it shipped is simply absent,
      // and the only evidence is one line in a log nobody is tailing. A process
      // that exits is visible to every orchestrator; one that lies is not.
      console.error("Error running migrations:", err);
      console.error("Refusing to start on a partially migrated database.");
      process.exit(1);
    }
  }

  //seed
  async function runSeed() {
    try {
      console.log("Running seed...");
      await db.seed.run(); // Runs seed to the latest state
      console.log("Seed completed successfully!");
    } catch (err) {
      console.error("Error running seed:", err);
    }
  }

  /**
   * Whether this container migrates the database on start (I10).
   *
   * **Default on, so nothing changes by upgrading.** The flag exists for the
   * operator who wants the schema change to be a deliberate step rather than
   * something they discover mid-deploy: with `KENER_AUTO_MIGRATE=false` the
   * container runs `npx knex migrate:latest` never, and refuses to start on a
   * schema that is behind rather than starting and quietly misbehaving.
   *
   * Refusing rather than starting is the whole point. An instance running new
   * code against an old schema is the failure this is meant to prevent, so
   * turning the automation off must not be a way to reach it by accident.
   */
  const autoMigrate = String(process.env.KENER_AUTO_MIGRATE ?? "true").toLowerCase() !== "false";

  async function assertSchemaIsCurrent() {
    const [completed, pending] = (await db.migrate.list()) as [unknown[], unknown[]];
    if (pending.length === 0) {
      console.log(`Schema is current (${completed.length} migrations applied, auto-migrate off).`);
      return;
    }
    console.error(`KENER_AUTO_MIGRATE is off and ${pending.length} migration(s) have not been applied:`);
    for (const item of pending) {
      console.error(`  - ${typeof item === "string" ? item : (item as { file?: string }).file}`);
    }
    console.error("Run `npx knex migrate:latest` against this database, then start again.");
    console.error("Refusing to start on a schema this release does not match.");
    process.exit(1);
  }

  // Migrate and seed *before* accepting traffic.
  //
  // These used to run inside the `listen` callback, so the port was already open
  // while the schema was still being changed. During a rolling deploy that
  // window is served by the new container against the old schema, and the
  // healthcheck answers 200 throughout it, because the database connection is
  // fine even when the tables are not. The orchestrator then routes real traffic
  // into a pod that cannot answer it.
  if (autoMigrate) {
    await runMigrations();
  } else {
    await assertSchemaIsCurrent();
  }
  // Seeded either way. The flag gates the *schema*, which is the irreversible
  // half; the seeds provision an org's own rows and are idempotent, and skipping
  // them would leave an instance that migrated cleanly and has nothing in it.
  await runSeed();
  // KENER-33. As the owner, after the schema is current: row-level security on
  // or off per KENER_POSTGRES_RLS, and the app role's privileges. Refuses to
  // start when the flag is on and the app's role would bypass every policy.
  if (!(await applyDatabaseRoles(db, appKnexConfig(knexOb) as Parameters<typeof knex>[0]))) {
    console.error("Refusing to start without the row-level security KENER_POSTGRES_RLS asks for.");
    process.exit(1);
  }
  await db.destroy();

  app.listen(PORT, () => {
    Startup();
    console.log("Kener is running on port " + PORT + "!");
  });

  // Graceful shutdown handler
  async function gracefulShutdown(signal: string) {
    console.log(`\nReceived ${signal}. Starting graceful shutdown...`);

    try {
      console.log("Shutting down schedulers...");
      await shutdownSchedulers();
      console.log("Schedulers shut down successfully.");

      console.log("Shutting down queues...");
      await shutdownQueues();
      console.log("Queues shut down successfully.");

      console.log("Closing database connection...");
      await dbInstance.close();
      console.log("Database connection closed successfully.");

      console.log("Graceful shutdown completed.");
      process.exit(0);
    } catch (err) {
      console.error("Error during graceful shutdown:", err);
      process.exit(1);
    }
  }

  // Handle termination signals
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
}

start();

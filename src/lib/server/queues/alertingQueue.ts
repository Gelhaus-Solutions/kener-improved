import type { MonitoringResult } from "../types/monitor.js";
import { Queue, Worker, Job, type JobsOptions } from "bullmq";
import q from "./q.js";
import {
  CreateIncident,
  InsertMonitoringData,
  AddIncidentComment,
  AddIncidentMonitor,
  GetIncidentByIDDashboard,
  GetAllSiteData,
  CreateNewIncidentWithCommentAndMonitor,
  IncidentCreateAlertMarkdown,
  ClosureCommentAlertMarkdown,
  IsUptimeLessThanXPercent,
  IsUptimeAtLeastXPercent,
} from "../controllers/controller.js";
import type { MonitorSettings, MonitorAlertConfigRecord, MonitorAlertV2Record } from "../types/db.js";
import { GetMonitorsParsed } from "../controllers/controller.js";
import {
  AddIncidentToAlert,
  CreateMonitorAlertV2,
  GetMonitorAlertConfigs,
  GetTriggersByMonitorAlertConfigId,
  ResolveMonitorAlertV2,
} from "../controllers/monitorAlertConfigController.js";
import type { IncidentInput } from "../controllers/incidentController.js";
import db from "../db/db.js";
import { MayHaveAlertConfig } from "../cache/alertConfigTags.js";
import { isRegionalEndpoint } from "../regions/multiRegion.js";
import { getUnixTime, differenceInSeconds } from "date-fns";
import { parseDbTimestamp } from "../tool.js";
import GC from "../../global-constants.js";
import { windowsAffecting, suppressesAlerts } from "../maintenance/cascade.js";
import { dispatchTrigger } from "../notification/dispatchTrigger.js";
import { alertIncidentComponentImpact, incidentSeverityFromAlertSeverity } from "../incidents/impact.js";
import { inspectCertificate } from "../services/certificateInspector.js";
import {
  assessCertificate,
  isFiring as isCertFiring,
  isRecovered as isCertRecovered,
  tlsEndpointFor,
  type CertVerdict,
} from "../services/certAssessment.js";
import { alertToVariables, siteDataToVariables } from "../notification/notification_utils.js";

import type { SiteDataForNotification } from "../notification/types.js";
import { emit } from "../events/emit.js";
import { currentOrgId } from "../events/eventContext.js";
import { recordLegacyDelivery } from "../events/legacyDeliveries.js";
import { ALERT_TRIGGER_CONSUMER } from "../events/consumers/alertTrigger.js";
import { effectiveMode } from "../events/consumers.js";
import triggersConsumer from "../events/consumers/triggers.js";
import { evaluateBurnRule, describeBurnRule, ruleFromConfig } from "../services/sloBurnAlert.js";
import { resolveScope } from "../services/slaEvaluator.js";
let alertingQueue: Queue | null = null;

let worker: Worker | null = null;
const queueName = "alertingQueue";
const jobNamePrefix = "alertingJob";

interface JobData {
  /**
   * The monitor's name, or - for an SLO_BURN_RATE job - the target's name. It is
   * only ever used for display: incident titles, notification variables.
   */
  monitor_name: string;
  /**
   * Null for an SLO_BURN_RATE job, which watches a target rather than a monitor.
   * `monitor_alerts_v2.monitor_tag` is nullable for exactly this reason, and one
   * such config watches exactly one target, so `config_id` alone identifies its
   * alert row.
   */
  monitor_tag: string | null;
  monitor_settings: MonitorSettings;
  monitor_alerts_configured: MonitorAlertConfigRecord;
  monitor_type: string;
  monitor_image: string;
  monitor_id: number;
  monitor_description: string;
  numerator: string;
  denominator: string;
  ts: number;
  status: string;
}

async function createNewIncident(
  alert: MonitorAlertV2Record,
  config: MonitorAlertConfigRecord,
  monitorName: string,
  monitorTag: string,
): Promise<{ incident_id: number }> {
  let startDateTime = getUnixTime(parseDbTimestamp(alert.created_at));
  let incidentInput: IncidentInput = {
    title: monitorName + " " + config.alert_for + ": " + config.alert_value,
    start_date_time: startDateTime,
    incident_source: "ALERT",
    // Mapped at the boundary, once, and an operator can change it afterwards.
    // The alert vocabulary (CRITICAL|WARNING) describes how serious the rule
    // considers itself; incident severity describes customer impact. They are
    // deliberately not unified - see incidents/impact.ts - so this is a
    // translation rather than a copy.
    severity: incidentSeverityFromAlertSeverity(config.severity),
    // C2c. The alert row's creation time *is* the moment Kener first observed
    // the problem, so detection is knowable here and nowhere else. It is the
    // same instant as `start_date_time` today, and they are separate columns
    // because they answer different questions: an operator may correct the start
    // to when the outage really began, and doing so must not rewrite when we
    // found out - that gap is exactly what MTTD measures.
    detected_at: startDateTime,
    // KENER-159. A draft stays on the dashboard until someone publishes it.
    status: config.create_incident === GC.DRAFT ? GC.DRAFT : undefined,
  };

  // Subscriber notification comes from AddIncidentComment (via
  // CreateNewIncidentWithCommentAndMonitor) — do not push here too.
  let update = IncidentCreateAlertMarkdown(alert, config, monitorName, monitorTag, GC.TRIGGERED);
  let incidentCreated = await CreateNewIncidentWithCommentAndMonitor(
    incidentInput,
    update,
    monitorTag,
    // NOT `config.alert_value`, which is what this passed until B7.
    //
    // The threshold is only a component impact for a STATUS alert. For LATENCY
    // it is milliseconds, for UPTIME a percentage, for CERT_EXPIRY days - and
    // `AddIncidentMonitor` rejects anything that is not one of its five values,
    // so it THREW. The throw lands before `notifyQuietly` below, so turning on
    // "create an incident" for a latency or uptime alert silently turned off
    // being notified about it: the alert row was already committed, so the alert
    // looked active while nobody was told.
    alertIncidentComponentImpact(config.alert_for, config.alert_value),
  );

  return incidentCreated;
}

/**
 * Opens an incident for a fired burn-rate alert.
 *
 * **Attached to every monitor the target resolves to**, not to one of them. A
 * page-scoped SLO is a promise about all of that page's components, so an
 * incident announcing its budget is burning is about all of them; picking one
 * arbitrarily would misreport which service is affected. A target that resolves
 * to nothing still gets an incident - the burn is real - it simply has no
 * component attached, which is what an operator would do by hand.
 */
/** The monitors an SLO burn alert's incident should be attached to. */
async function sloIncidentMonitorTags(config: MonitorAlertConfigRecord): Promise<string[]> {
  if (!config.sla_target_id) return [];
  const target = await db.getSlaTargetById(config.sla_target_id);
  return target ? await resolveScope(target) : [];
}

/** The measured burn rates, phrased for an incident body. */
async function sloBurnDetail(config: MonitorAlertConfigRecord): Promise<string> {
  const rule = ruleFromConfig(config);
  if (!rule || !config.sla_target_id) return "burn-rate threshold exceeded";
  const rows = await db.getSlaEvaluations([config.sla_target_id]);
  return rows.length > 0 ? describeBurnRule(rule, rows[0]) : "burn-rate threshold exceeded";
}

/**
 * What a burn-rate incident declares about the monitors in its scope.
 *
 * **Named and exported so the decision can be tested rather than trusted.** The
 * property that matters is not the word: it is that this impact projects onto a
 * null `monitor_impact`, so no synthetic sample is ever written over the
 * monitors' realtime data. `sloImpactWritesNoOverlay` in the test file pins
 * exactly that, because the failure it guards against is silent - the page
 * simply starts showing an outage nobody observed, and the SLO that raised the
 * alert gets worse because of it.
 */
export const SLO_INCIDENT_COMPONENT_IMPACT = "OPERATIONAL" as const;

async function createSloIncident(
  alert: MonitorAlertV2Record,
  config: MonitorAlertConfigRecord,
  targetName: string,
  monitorTags: string[],
  detail: string,
): Promise<{ incident_id: number }> {
  const startDateTime = getUnixTime(parseDbTimestamp(alert.created_at));
  const incidentInput: IncidentInput = {
    title: `${targetName} error budget burning fast`,
    start_date_time: startDateTime,
    incident_source: "ALERT",
    severity: incidentSeverityFromAlertSeverity(config.severity),
    detected_at: startDateTime,
    status: config.create_incident === GC.DRAFT ? GC.DRAFT : undefined,
  };

  const body =
    `${config.alert_description || "SLO burn-rate alert triggered"}\n\n` +
    `| Setting | Value |\n| :--- | :--- |\n` +
    `| **SLO target** | ${targetName} |\n` +
    `| **Measured** | ${detail} |\n` +
    `| **Severity** | ${config.severity} |\n`;

  const created = await CreateIncident(incidentInput);
  await AddIncidentComment(created.incident_id, body, GC.INVESTIGATING, startDateTime);
  for (const tag of monitorTags) {
    // OPERATIONAL, and this is a correctness fix rather than a wording choice.
    //
    // A burn-rate alert says the error budget is being consumed too fast. It
    // does NOT say these monitors are failing right now: the burn is computed
    // from their own history, and the service is very often up at the moment
    // the rule fires. Declaring MAJOR_OUTAGE here, which is what GC.DOWN
    // resolves to, asserted an outage nothing had observed.
    //
    // **And it fed back into the number it was reporting on.** An open incident
    // with a non-null `monitor_impact` makes `monitorExecuteQueue` write a
    // synthetic row over the monitor's realtime data every minute it stays
    // open. `slaEvaluator` reads exactly that data, through the hourly rollups
    // and the raw tail. So the incident manufactured the downtime that kept its
    // own burn rate high, and left the invented outage in ninety days of bars
    // and in every uptime percentage afterwards.
    //
    // OPERATIONAL projects onto a null `monitor_impact`, which `impact.ts`
    // documents as "write no overlay row at all" rather than "write an UP row",
    // so the monitors keep showing whatever they actually reported. The
    // incident still opens, still carries its severity, and still names these
    // components; only the false claim about their status is gone.
    await AddIncidentMonitor(created.incident_id, tag, SLO_INCIDENT_COMPONENT_IMPACT);
  }
  return created;
}

async function closeIncident(
  alert: MonitorAlertV2Record,
  config: MonitorAlertConfigRecord,
  monitorName: string,
  monitorTag: string,
): Promise<void> {
  //check if incident is already resolved
  if (!alert.incident_id) {
    console.log("No incident associated with this alert");
    return;
  }
  let incident = await GetIncidentByIDDashboard({
    incident_id: alert.incident_id,
  });
  if (!incident || incident.status === GC.CLOSED || incident.state === GC.RESOLVED) {
    console.log("Incident is already resolved or not found");
    return;
  }

  let incident_id = alert.incident_id;
  const comment = ClosureCommentAlertMarkdown(alert, config, monitorName, monitorTag, GC.RESOLVED);
  const updatedAt = getUnixTime(parseDbTimestamp(alert.updated_at));
  // Subscriber notification comes from AddIncidentComment — do not push here too.
  await AddIncidentComment(incident_id, comment, GC.RESOLVED, updatedAt);
}

async function sendAlertNotifications(
  activeAlert: MonitorAlertV2Record,
  monitor_alerts_configured: MonitorAlertConfigRecord,
  templateSiteVars: SiteDataForNotification,
  monitorTag?: string,
  /**
   * The alert event these notifications belong to, when the caller has one.
   *
   * Optional so anything that calls this without an event keeps working. When it
   * is present, each trigger gets a delivery row and a failure becomes visible
   * on the delivery log instead of being swallowed along with everything else
   * `notifyQuietly` catches.
   */
  eventId?: string,
): Promise<void> {
  // The cutover switch. Once the `triggers` consumer is live it resolves the
  // same triggers from the same event and sends them through the same
  // `dispatchTrigger`, so continuing here would notify every destination twice.
  //
  // Checked at the top rather than per trigger: a flip landing halfway through
  // this loop would send some of an alert's triggers from each path, which is
  // the one outcome worse than either path alone.
  if ((await effectiveMode(triggersConsumer)) === "live") {
    return;
  }

  const templateAlertVars = alertToVariables(monitor_alerts_configured, activeAlert, templateSiteVars, monitorTag);
  const triggers = await GetTriggersByMonitorAlertConfigId(monitor_alerts_configured.id);
  const orgId = currentOrgId();
  const variables = { ...templateAlertVars, ...templateSiteVars };

<<<<<<< HEAD
  for (const trigger of triggers) {
    const result = await dispatchTrigger(trigger, variables);

    // A skip writes no row, matching what this loop did before the delivery log
    // existed. An email trigger with its addresses deleted is a configuration
    // the operator can see on the triggers screen; a DEAD row per alert for it
    // would be noise on the one screen that must stay readable.
    if (eventId && !result.skipped) {
      await recordLegacyDelivery({
        event_id: eventId,
        org_id: orgId,
        consumer: ALERT_TRIGGER_CONSUMER,
        target_type: "trigger",
        target_id: String(trigger.id),
        ok: result.ok,
        error: result.error,
        request_headers: result.request_headers,
        duration_ms: result.duration_ms,
      });
    }

    // Preserved from before the delivery log existed: one bad trigger must not
    // stop the ones after it. An unsupported type used to `throw` here, which
    // abandoned every trigger queued behind it; `dispatchTrigger` returns it as
    // an ordinary failure instead, so the loop finishes.
    if (result.error) {
      console.error(
        `Trigger ${trigger.id} (${trigger.trigger_type}) failed for alert ${activeAlert.id}: ${result.error}`,
      );
=======
  for (let i = 0; i < triggers.length; i++) {
    const { id, name } = triggers[i];

    // One failing trigger must not keep the others from being notified.
    try {
      // Use the trigger as it is now: an earlier send can take long.
      const trigger = await db.getTriggerByID(id);
      if (!trigger || trigger.trigger_status === "INACTIVE") continue;

      // Fetch trigger template
      const triggerMetaParsed = JSON.parse(trigger.trigger_meta) as TriggerMeta;
      // Handle only email for now
      if (trigger.trigger_type === "email") {
        const toAddresses = triggerMetaParsed.to
          .trim()
          .split(",")
          .map((addr) => addr.trim())
          .filter((addr) => addr.length > 0);
        if (toAddresses.length === 0) {
          continue;
        }
        await sendEmail(
          triggerMetaParsed.email_body,
          triggerMetaParsed.email_subject,
          { ...templateAlertVars, ...templateSiteVars },
          toAddresses,
          triggerMetaParsed.from,
        );
      } else if (trigger.trigger_type === "webhook") {
        await sendWebhook(
          triggerMetaParsed.webhook_body,
          { ...templateAlertVars, ...templateSiteVars },
          triggerMetaParsed.url,
          JSON.stringify(triggerMetaParsed.headers),
          triggerMetaParsed.webhook_response_contains,
        );
      } else if (trigger.trigger_type === "discord") {
        await sendDiscord(
          triggerMetaParsed.discord_body,
          { ...templateAlertVars, ...templateSiteVars },
          triggerMetaParsed.url,
        );
      } else if (trigger.trigger_type === "slack") {
        await sendSlack(
          triggerMetaParsed.slack_body,
          { ...templateAlertVars, ...templateSiteVars },
          triggerMetaParsed.url,
        );
      } else {
        throw new Error("Unsupported trigger type for testing");
      }
    } catch (error) {
      console.error(`Error sending alert notification with trigger ${name}:`, error);
>>>>>>> 201127efca03d45924c93c1a1b7fdb1083d38491
    }
  }
}

const getQueue = () => {
  if (!alertingQueue) {
    alertingQueue = q.createQueue(queueName);
  }
  return alertingQueue;
};

/**
 * The burn-rate verdict for an SLO_BURN_RATE config, or null when it cannot be
 * reached.
 *
 * Null for a config with no target, a malformed rule, or a target that has not
 * been evaluated yet. Every one of those is "do nothing" rather than "fire":
 * a config nobody finished writing must not page somebody, and a target whose
 * first evaluation has not run yet has no burn rate to judge.
 */
async function sloBurnVerdict(config: MonitorAlertConfigRecord): Promise<"FIRING" | "RECOVERED" | "HOLD" | null> {
  if (!config.sla_target_id) return null;
  const rule = ruleFromConfig(config);
  if (!rule) return null;
  const rows = await db.getSlaEvaluations([config.sla_target_id]);
  if (rows.length === 0) return null;
  return evaluateBurnRule(rows[0], rule);
}

/**
 * B7. The certificate verdict for a CERT_EXPIRY config, or null when the
 * certificate cannot be read at all.
 *
 * **Resolved from the monitor rather than from a second piece of config**, so an
 * operator who has already said where the service is does not say it twice and
 * there is no second copy to keep in step when it moves.
 *
 * Three separate reasons to answer null, and all three mean "do nothing" rather
 * than "fire": a monitor that has gone away, a monitor with no TLS to inspect
 * (a certificate alert on a PING monitor is a configuration mistake, not an
 * outage), and a host that would not complete a handshake. The last is the
 * important one - see `assessCertificate` on why UNREACHABLE must neither fire
 * nor resolve.
 *
 * Cached per tick is deliberately NOT done: this runs once a day per config, so
 * a handshake is cheap here in a way it never was in `monitorResponseQueue`.
 */
async function certVerdict(config: MonitorAlertConfigRecord): Promise<{ verdict: CertVerdict; detail: string } | null> {
  if (!config.monitor_tag) return null;

  const monitors = await GetMonitorsParsed({ tag: config.monitor_tag });
  const monitor = monitors[0];
  if (!monitor) return null;

  const endpoint = tlsEndpointFor(
    monitor.monitor_type,
    (monitor.type_data ?? {}) as unknown as Record<string, unknown>,
  );
  if (!endpoint) {
    // Said out loud rather than swallowed: this is an alert that can never fire,
    // and silence would leave the operator believing it is watching something.
    console.warn(
      `alerting: CERT_EXPIRY config ${config.id} watches monitor "${config.monitor_tag}", which has no TLS endpoint to inspect`,
    );
    return null;
  }

  const thresholdDays = parseInt(config.alert_value, 10);
  if (!Number.isFinite(thresholdDays)) return null;

  const inspection = await inspectCertificate(endpoint.host, endpoint.port);
  const assessment = assessCertificate(inspection, thresholdDays);
  return { verdict: assessment.verdict, detail: assessment.detail };
}

/**
 * Evaluates whether the monitor currently violates the alert condition.
 *
 * Returns null for a config whose alert_for this build does not handle, which
 * the caller treats as "nothing to do" rather than an error.
 */
async function evaluateIsAffected(
  job: JobData,
  threshold: number,
  unmaskMaintenance: boolean,
): Promise<boolean | null> {
  const { monitor_tag, numerator, denominator, monitor_alerts_configured } = job;
  const alertValue = monitor_alerts_configured.alert_value;

  if (monitor_alerts_configured.alert_for === GC.STATUS) {
    //alertValue can be DOWN or DEGRADED
    return await db.consecutivelyStatusFor(monitor_tag as string, alertValue, threshold, unmaskMaintenance);
  }
  if (monitor_alerts_configured.alert_for === GC.LATENCY) {
    return await db.consecutivelyLatencyGreaterThan(
      monitor_tag as string,
      parseFloat(alertValue),
      threshold,
      unmaskMaintenance,
    );
  }
  if (monitor_alerts_configured.alert_for === GC.UPTIME) {
    return await IsUptimeLessThanXPercent(
      monitor_tag as string,
      parseFloat(alertValue),
      threshold,
      numerator,
      denominator,
    );
  }
  if (monitor_alerts_configured.alert_for === GC.SLO_BURN_RATE) {
    const verdict = await sloBurnVerdict(monitor_alerts_configured);
    // null means the config or its target is not in a state to judge, which the
    // caller already treats as "nothing to do".
    if (verdict === null) return null;
    // HOLD is deliberately *not* affected. Paired with `evaluateIsRecovered`
    // also answering false, it leaves an open alert open and a closed one
    // closed - the hysteresis that stops a burn rate hovering at the threshold
    // notifying on alternating five-minute ticks.
    return verdict === "FIRING";
  }
  if (monitor_alerts_configured.alert_for === GC.CERT_EXPIRY) {
    const result = await certVerdict(monitor_alerts_configured);
    if (result === null) return null;
    // `isFiring` answers null for UNREACHABLE, which is the same "cannot tell"
    // contract the burn rule uses and the caller already handles.
    return isCertFiring(result.verdict);
  }
  return null;
}

/** The recovery side of evaluateIsAffected: has the monitor been healthy long enough to resolve. */
async function evaluateIsRecovered(job: JobData, threshold: number, unmaskMaintenance: boolean): Promise<boolean> {
  const { monitor_tag, numerator, denominator, monitor_alerts_configured } = job;
  const alertValue = monitor_alerts_configured.alert_value;

  if (monitor_alerts_configured.alert_for === GC.STATUS) {
    return await db.consecutivelyStatusFor(monitor_tag as string, GC.UP, threshold, unmaskMaintenance);
  }
  if (monitor_alerts_configured.alert_for === GC.LATENCY) {
    return await db.consecutivelyLatencyLessThan(
      monitor_tag as string,
      parseFloat(alertValue),
      threshold,
      unmaskMaintenance,
    );
  }
  if (monitor_alerts_configured.alert_for === GC.UPTIME) {
    return await IsUptimeGreaterThanXPercent(
      monitor_tag as string,
      parseFloat(alertValue),
      threshold,
      numerator,
      denominator,
    );
  }
  if (monitor_alerts_configured.alert_for === GC.SLO_BURN_RATE) {
    // Only an explicit RECOVERED resolves. A null verdict - the target stopped
    // being evaluated, or its rule became unreadable - must NOT resolve an open
    // alert: "we can no longer tell" is not "it got better", and resolving there
    // would close every burn alert the moment monitoring broke.
    return (await sloBurnVerdict(monitor_alerts_configured)) === "RECOVERED";
  }
  if (monitor_alerts_configured.alert_for === GC.CERT_EXPIRY) {
    // Same reasoning, same shape: only a certificate we could actually read and
    // found healthy closes the alert. An unreachable host does not.
    const result = await certVerdict(monitor_alerts_configured);
    return result !== null && isCertRecovered(result.verdict);
  }
  return false;
}

/**
 * Sends the configured triggers, swallowing failures.
 *
 * Deliberately does not throw. By the time this runs the alert state is already
 * committed, and a retried job re-reads that state and finds nothing to do, so
 * throwing would fail the job without ever redelivering the message. Delivery
 * needs its own durable record to retry properly; that is what the P2 event bus
 * is for.
 */
async function notifyQuietly(
  activeAlert: MonitorAlertV2Record,
  config: MonitorAlertConfigRecord,
  templateSiteVars: SiteDataForNotification,
  monitorTag: string,
  eventId?: string,
): Promise<void> {
  try {
    await sendAlertNotifications(activeAlert, config, templateSiteVars, monitorTag, eventId);
  } catch (error) {
    console.error("Error sending alert notifications:", error);
  }
}

const addWorker = () => {
  if (worker) return worker;

<<<<<<< HEAD
  // Error handling here is deliberately not uniform, so read before widening a
  // catch. This queue is created with attempts: 3 and exponential backoff, and
  // wrapping the whole body in one catch (as it used to be) made every one of
  // those retries dead code: a transient database failure silently dropped an
  // alert. What throws and what does not:
  //
  //   evaluation    swallowed - a malformed config is permanent, and retrying
  //                 it three times only delays the same failure
  //   persistence   THROWS    - exactly what the retries exist for
  //   notification  swallowed - see notifyQuietly
  //
  // Anything added here that must not be lost (the P2 outbox emit, in
  // particular) belongs in the persistence section, unguarded.
  worker = q.createWorker(getQueue(), async (job: Job): Promise<void> => {
    const jobData = job.data as JobData;
    const { monitor_name, monitor_tag, monitor_alerts_configured } = jobData;
    const siteData = await GetAllSiteData();
    const templateSiteVars = siteDataToVariables(siteData);

    /**
     * D4. Whether a maintenance window is deliberately leaving alerting on.
     *
     * Only when a window actually reaches this monitor and declines to suppress.
     * Outside a window there is nothing to unmask, and unmasking anyway would
     * change what an ordinary evaluation sees: a MAINTENANCE row left in the
     * lookback by a window that ended an hour ago would start counting again.
     *
     * A failure here leaves it masked, which is the pre-D4 behaviour and the
     * quieter direction: a missed page during planned work beats paging the
     * on-call because a maintenance lookup threw.
     */
    let unmaskMaintenance = false;
    try {
      const windows = await windowsAffecting(monitor_tag as string, getUnixTime(new Date()));
      unmaskMaintenance = windows.length > 0 && !suppressesAlerts(windows);
    } catch (error) {
      console.error("Maintenance window lookup failed, leaving alerting masked:", error);
    }

    // ---- Evaluation ----------------------------------------------------
    let isAffected: boolean | null;
    try {
      isAffected = await evaluateIsAffected(jobData, monitor_alerts_configured.failure_threshold, unmaskMaintenance);
    } catch (error) {
      console.error("Error evaluating alert condition:", error);
      return;
    }
    if (isAffected === null) {
      return;
    }

    // ---- State and persistence -----------------------------------------
    // No try/catch by design. A throw fails the job and BullMQ retries it.
    const alertsExisting = await GetMonitorAlertsV2({
      config_id: monitor_alerts_configured.id,
      // `undefined`, not `null`: the repository only adds the clause when the
      // field is defined, and knex would render an explicit null as `= NULL`,
      // which matches no row. An SLO config watches exactly one target, so
      // `config_id` alone already identifies its alert.
      monitor_tag: monitor_tag ?? undefined,
      alert_status: GC.TRIGGERED,
    });
    let activeAlert: MonitorAlertV2Record | null = alertsExisting.length > 0 ? alertsExisting[0] : null;

    if (isAffected) {
      // Already alerting for this monitor and config; nothing to do.
      if (activeAlert) {
        return;
      }

      // The alert row and its event commit together. Without that, a crash
      // between the two loses the event permanently: the retried job finds the
      // alert already TRIGGERED and returns early, so nothing ever emits it.
      // This is the persistence section, so a throw here is a retry, by design.
      let triggeredEventId: string | undefined;
      activeAlert = await db.withTransaction(async () => {
        const created = await CreateMonitorAlertV2(monitor_alerts_configured.id, monitor_tag);
        const emitted = await emit({
          org_id: currentOrgId(),
          type: "monitor.alert_triggered",
          aggregate_id: created.id,
          // One alert row triggers exactly once, so its id is the natural key.
          idempotency_key: `monitor.alert_triggered:${created.id}`,
          payload: {
            alert_id: created.id,
            config_id: monitor_alerts_configured.id,
            monitor_tag,
            monitor_name,
            alert_for: monitor_alerts_configured.alert_for,
            alert_value: monitor_alerts_configured.alert_value,
            severity: monitor_alerts_configured.severity,
            failure_threshold: monitor_alerts_configured.failure_threshold,
          },
        });
        triggeredEventId = emitted.event_id;
        return created;
      });

      if (
        monitor_alerts_configured.create_incident === GC.YES ||
        monitor_alerts_configured.create_incident === GC.DRAFT
      ) {
        const newIncidentNumber =
          monitor_alerts_configured.alert_for === GC.SLO_BURN_RATE
            ? await createSloIncident(
                activeAlert,
                monitor_alerts_configured,
                monitor_name,
                await sloIncidentMonitorTags(monitor_alerts_configured),
                await sloBurnDetail(monitor_alerts_configured),
              )
            : await createNewIncident(activeAlert, monitor_alerts_configured, monitor_name, monitor_tag as string);
        //update alert with incident number
        if (newIncidentNumber && newIncidentNumber.incident_id > 0) {
          activeAlert = await AddIncidentToAlert(activeAlert.id, newIncidentNumber.incident_id);
=======
  worker = q.createWorker(getQueue(), async function evaluate(job: Job): Promise<void> {
    const { monitor_name, monitor_tag, numerator, denominator, status } = job.data as JobData;
    const siteData = await GetAllSiteData();
    const templateSiteVars = siteDataToVariables(siteData);
    try {
      // Use the config as it is now. Evaluations with an old and a new threshold would undo each other's change.
      const [monitor_alerts_configured] = await GetMonitorAlertConfigs({
        id: (job.data as JobData).monitor_alerts_configured.id,
        is_active: GC.YES,
      });
      if (!monitor_alerts_configured) return;

      const typeOfConfig = monitor_alerts_configured.alert_for;
      const alertValue = monitor_alerts_configured.alert_value;
      const failureThreshold = monitor_alerts_configured.failure_threshold;
      const successThreshold = monitor_alerts_configured.success_threshold;

      // Get the alert of this specific monitor + config combination. Read it before the checks: an evaluation changes
      // the alert only if no other one changed it since.
      const latestAlert = await db.getLatestMonitorAlertV2(monitor_alerts_configured.id, monitor_tag);
      let activeAlert = latestAlert?.alert_status === GC.TRIGGERED ? latestAlert : undefined;

      // Determine if monitor is affected based on alert type
      let isAffected = false;
      let isUp = false;
      if (typeOfConfig === GC.STATUS) {
        //alertValue can be DOWN or DEGRADED
        isAffected = await db.consecutivelyStatusFor(monitor_tag, alertValue, failureThreshold);
      } else if (typeOfConfig === GC.LATENCY) {
        isAffected = await db.consecutivelyLatencyGreaterThan(monitor_tag, parseFloat(alertValue), failureThreshold);
      } else if (typeOfConfig === GC.UPTIME) {
        isAffected = await IsUptimeLessThanXPercent(
          monitor_tag,
          failureThreshold,
          parseFloat(alertValue),
          numerator,
          denominator,
        );
      } else {
        return;
      }

      if (isAffected) {
        // Trigger alert if not already active for this monitor
        if (!activeAlert) {
          activeAlert = await CreateMonitorAlertV2(monitor_alerts_configured.id, monitor_tag, latestAlert?.id ?? 0);
          // Another evaluation created an alert, the dashboard reopened one, or the monitor is no longer in the config
          if (!activeAlert) return;
          if (monitor_alerts_configured.create_incident === GC.YES) {
            let newIncidentNumber = await createNewIncident(
              activeAlert,
              monitor_alerts_configured,
              monitor_name,
              monitor_tag,
            );
            //update alert with incident number
            if (newIncidentNumber && newIncidentNumber.incident_id > 0) {
              const { incident_id } = newIncidentNumber;
              if (!(await db.addIncidentToAlert(activeAlert.id, incident_id, GC.TRIGGERED))) {
                // The alert was resolved while its incident was created, so nothing closed the incident. Close it before
                // the alert points to it, so that the evaluation that resolved the alert cannot close it too.
                const resolvedAlert = await db.getMonitorAlertV2ById(activeAlert.id);
                if (resolvedAlert) {
                  await closeIncident(
                    { ...resolvedAlert, incident_id },
                    monitor_alerts_configured,
                    monitor_name,
                    monitor_tag,
                  );
                }
                await AddIncidentToAlert(activeAlert.id, incident_id);
              }
              activeAlert = { ...activeAlert, incident_id };
            }
          }
          // Send triggered alert notifications
          await sendAlertNotifications(activeAlert, monitor_alerts_configured, templateSiteVars, monitor_tag);
          // A parallel evaluation of newer data may have found no alert to resolve yet
          await evaluate(job);
        }
      } else {
        // Resolve any existing alert
        if (activeAlert) {
          if (typeOfConfig === GC.STATUS) {
            isUp = await db.consecutivelyStatusFor(monitor_tag, GC.UP, successThreshold);
          } else if (typeOfConfig === GC.LATENCY) {
            isUp = await db.consecutivelyLatencyLessThan(monitor_tag, parseFloat(alertValue), successThreshold);
          } else if (typeOfConfig === GC.UPTIME) {
            const isUptimeBack = (lastX: number) =>
              IsUptimeAtLeastXPercent(monitor_tag, lastX, parseFloat(alertValue), numerator, denominator);
            // The uptime of a window without counted checks is NaN: not below the value, but not back either.
            isUp = (await isUptimeBack(failureThreshold)) && (await isUptimeBack(successThreshold));
          } else {
            isUp = false;
          }

          if (!isUp) {
            // Not yet recovered
            return;
          }

          //resolve the alert
          activeAlert = await ResolveMonitorAlertV2(activeAlert.id);
          // Another evaluation resolved the alert, and that one notifies
          if (!activeAlert) return;

          // If alert has an incident, add closure comment
          if (activeAlert.incident_id) {
            await closeIncident(activeAlert, monitor_alerts_configured, monitor_name, monitor_tag);
          }

          // Send resolution notifications
          await sendAlertNotifications(activeAlert, monitor_alerts_configured, templateSiteVars, monitor_tag);
          // A parallel evaluation of newer data may have found the alert still active
          await evaluate(job);
>>>>>>> 201127efca03d45924c93c1a1b7fdb1083d38491
        }
      }

      await notifyQuietly(
        activeAlert,
        monitor_alerts_configured,
        templateSiteVars,
        monitor_tag ?? "",
        triggeredEventId,
      );
      return;
    }

    // Not affected, and nothing outstanding to resolve.
    if (!activeAlert) {
      return;
    }

    let isUp: boolean;
    try {
      isUp = await evaluateIsRecovered(jobData, monitor_alerts_configured.success_threshold, unmaskMaintenance);
    } catch (error) {
      console.error("Error evaluating alert recovery:", error);
      return;
    }
    if (!isUp) {
      // Not yet recovered
      return;
    }

    //resolve the alert
    const alertToResolve = activeAlert;
    let resolvedEventId: string | undefined;
    activeAlert = await db.withTransaction(async () => {
      const resolved = await UpdateMonitorAlertV2Status(alertToResolve.id, GC.RESOLVED);
      const emitted = await emit({
        org_id: currentOrgId(),
        type: "monitor.alert_resolved",
        aggregate_id: resolved.id,
        idempotency_key: `monitor.alert_resolved:${resolved.id}`,
        payload: {
          alert_id: resolved.id,
          config_id: monitor_alerts_configured.id,
          monitor_tag,
          monitor_name,
          incident_id: resolved.incident_id,
          alert_for: monitor_alerts_configured.alert_for,
          alert_value: monitor_alerts_configured.alert_value,
          severity: monitor_alerts_configured.severity,
          success_threshold: monitor_alerts_configured.success_threshold,
        },
      });
      resolvedEventId = emitted.event_id;
      return resolved;
    });

    // If alert has an incident, add closure comment
    if (activeAlert.incident_id) {
      await closeIncident(activeAlert, monitor_alerts_configured, monitor_name, monitor_tag ?? "");
    }

    await notifyQuietly(activeAlert, monitor_alerts_configured, templateSiteVars, monitor_tag ?? "", resolvedEventId);
  });

  worker.on("completed", (job: Job, returnvalue: any) => {
    // const { monitor_tag, ts, status } = job.data as JobData;
    // console.log(`🚨 Alerting: ${monitor_tag} @ ${new Date(ts * 1000).toISOString()}`);
  });

  return worker;
};

export const push = async (monitor_tag: string, ts: number, status: string, options?: JobsOptions) => {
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

  // Most monitors have no alert config, and this runs for every datapoint of
  // every monitor every minute. One Redis lookup instead of the two queries
  // below. Answers true whenever it cannot be certain, so a Redis problem costs
  // queries rather than alerts.
  if (!(await MayHaveAlertConfig(monitor_tag))) {
    return;
  }

  /**
   * B12b. A regional endpoint does not alert on its own behalf.
   *
   * Enno's Q3 decision: alerting fires per SERVICE and names the region. Every
   * endpoint is an ordinary monitor with its own tag and `monitor_alerts_config`
   * is keyed on `monitor_tag`, so without this a correlated outage on a
   * twelve-region service pages twelve times. B12d makes it concrete rather than
   * theoretical: folding an existing set of regional monitors carries over the
   * alert configs they are already watched by.
   *
   * **Placed AFTER the `MayHaveAlertConfig` gate on purpose.** That gate is the
   * cheap one and it eliminates the overwhelming majority of monitor-minutes, so
   * this query only runs for a monitor that genuinely has an alert configured.
   * Ahead of it, this would be an indexed read per monitor per minute for
   * nothing.
   *
   * Fails open; see `isRegionalEndpoint`.
   */
  if (await isRegionalEndpoint(monitor_tag)) {
    return;
  }

  //fetch monitorTyped from monitor_tag
  const monitors = await GetMonitorsParsed({ tag: monitor_tag });
  if (monitors.length === 0) {
    return;
  }
  const monitor = monitors[0];
  const monitorSettings = monitor.monitor_settings_json as MonitorSettings;

  //check if alerting is enabled for this monitor
  //get all monitor alert configs
  const monitorAlertsConfigurations = await GetMonitorAlertConfigs({
    monitor_tag: monitor.tag,
    is_active: GC.YES,
  });

  if (monitorAlertsConfigurations.length === 0) {
    return;
  }

  for (const monitorAlertConfig of monitorAlertsConfigurations) {
    const deDupId = `${monitor_tag}-${ts}-${monitorAlertConfig.id}`;

    const jobOptions: JobsOptions = {
      ...options,
      deduplication: {
        id: deDupId,
      },
    };
    await queue.add(
      jobNamePrefix + "_" + monitor_tag,
      {
        monitor_name: monitor.name,
        monitor_tag,
        monitor_settings: monitorSettings,
        monitor_alerts_configured: monitorAlertConfig,
        monitor_type: monitor.monitor_type,
        monitor_image: monitor.image,
        monitor_id: monitor.id,
        monitor_description: monitor.description,
        numerator: monitor.monitor_settings_json?.uptime_formula_numerator || GC.defaultNumeratorStr,
        denominator: monitor.monitor_settings_json?.uptime_formula_denominator || GC.defaultDenominatorStr,
        ts,
        status,
      },
      jobOptions,
    );
  }
};

/**
 * Enqueues a burn-rate evaluation for every active SLO_BURN_RATE config (F1b).
 *
 * **Driven by `slaScheduler`, not by a sample landing.** Every other alert here
 * is pushed by `push()` when a monitor reports, because that is when a monitor's
 * condition can have changed. An SLO's burn rate changes when its evaluation is
 * recomputed, which is a different clock - and a page- or category-scoped target
 * has no single monitor whose sample would stand for it anyway.
 *
 * Deduplicated on `(config, ts)` like the monitor path, so a scheduler tick
 * delivered twice evaluates once.
 */
export const pushSloBurnRate = async (ts: number, options?: JobsOptions) => {
  const configs = await GetMonitorAlertConfigs({
    alert_for: GC.SLO_BURN_RATE as MonitorAlertConfigRecord["alert_for"],
    is_active: GC.YES,
  });
  if (configs.length === 0) return;

  const queue = getQueue();
  addWorker();

  const jobOptions: JobsOptions = {
    ...(options ?? {}),
    removeOnComplete: { age: 300, count: 100 },
    removeOnFail: { age: 24 * 3600 },
  };

  let pushed = 0;
  for (const config of configs) {
    // A config whose target was deleted is skipped rather than evaluated: the
    // worker would answer null and do nothing anyway, and this saves the job.
    if (!config.sla_target_id) continue;
    const target = await db.getSlaTargetById(config.sla_target_id);
    if (!target) continue;

    await queue.add(
      jobNamePrefix + "_slo_" + config.id,
      {
        monitor_name: target.name,
        // Null on purpose. See JobData.
        monitor_tag: null,
        monitor_settings: {} as MonitorSettings,
        monitor_alerts_configured: config,
        monitor_type: "SLO",
        monitor_image: "",
        monitor_id: 0,
        monitor_description: "",
        numerator: GC.defaultNumeratorStr,
        denominator: GC.defaultDenominatorStr,
        ts,
        status: "",
      },
      { ...jobOptions, deduplication: { id: `slo-${config.id}-${ts}` } },
    );
    pushed++;
  }
  if (pushed > 0) console.log(`SLO: pushed ${pushed} burn-rate evaluation(s)`);
};

/**
 * Enqueues a certificate evaluation for every active CERT_EXPIRY config (B7).
 *
 * **Scheduled daily rather than pushed by a sample, and that is the whole
 * reason this exists separately from `push`.** STATUS and LATENCY are evaluated
 * from each monitoring sample, which for a certificate would mean a TLS
 * handshake per monitor per minute: hundreds of thousands of pointless
 * handshakes a day against other people's servers, to re-read a value that
 * changes about once a quarter. The SLO_BURN_RATE path already established the
 * shape for an alert whose clock is not the sample clock, and this follows it.
 *
 * Deduplicated on `(config, ts)`, so a scheduler tick delivered twice evaluates
 * once. The monitor is resolved inside the worker rather than here: a handshake
 * belongs in the job, not in the loop that queues them.
 */
export const pushCertExpiry = async (ts: number, options?: JobsOptions) => {
  const configs = await GetMonitorAlertConfigs({
    alert_for: GC.CERT_EXPIRY as MonitorAlertConfigRecord["alert_for"],
    is_active: GC.YES,
  });
  if (configs.length === 0) return;

  const queue = getQueue();
  addWorker();

  const jobOptions: JobsOptions = {
    ...(options ?? {}),
    removeOnComplete: { age: 300, count: 100 },
    removeOnFail: { age: 24 * 3600 },
  };

  let pushed = 0;
  for (const config of configs) {
    if (!config.monitor_tag) continue;
    const monitors = await GetMonitorsParsed({ tag: config.monitor_tag });
    const monitor = monitors[0];
    // A config whose monitor was deleted is skipped rather than queued: the
    // worker would answer null and do nothing anyway.
    if (!monitor) continue;

    await queue.add(
      jobNamePrefix + "_cert_" + config.id,
      {
        monitor_name: monitor.name,
        monitor_tag: config.monitor_tag,
        monitor_settings: (monitor.monitor_settings_json ?? {}) as MonitorSettings,
        monitor_alerts_configured: config,
        monitor_type: monitor.monitor_type,
        monitor_image: monitor.image ?? "",
        monitor_id: monitor.id,
        monitor_description: monitor.description ?? "",
        numerator: GC.defaultNumeratorStr,
        denominator: GC.defaultDenominatorStr,
        ts,
        // No status: this alert does not read the monitor's samples at all.
        status: "",
      },
      { ...jobOptions, deduplication: { id: `cert-${config.id}-${ts}` } },
    );
    pushed++;
  }
  if (pushed > 0) console.log(`Certificates: pushed ${pushed} expiry evaluation(s)`);
};

//graceful shutdown
export const shutdown = async () => {
  if (worker) {
    await worker.close();
    worker = null;
  }
};

export default {
  push,
  pushSloBurnRate,
  pushCertExpiry,
  shutdown,
};

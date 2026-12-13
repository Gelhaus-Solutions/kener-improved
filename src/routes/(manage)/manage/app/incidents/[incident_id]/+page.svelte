<script lang="ts">
  import { Button } from "$lib/components/ui/button/index.js";
  import { Input } from "$lib/components/ui/input/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import { Textarea } from "$lib/components/ui/textarea/index.js";
  import { Spinner } from "$lib/components/ui/spinner/index.js";
  import { Badge } from "$lib/components/ui/badge/index.js";
  import { Switch } from "$lib/components/ui/switch/index.js";
  import * as Card from "$lib/components/ui/card/index.js";
  import * as Select from "$lib/components/ui/select/index.js";
  import * as Breadcrumb from "$lib/components/ui/breadcrumb/index.js";
  import * as Dialog from "$lib/components/ui/dialog/index.js";
  import * as DropdownMenu from "$lib/components/ui/dropdown-menu/index.js";
  import SaveIcon from "@lucide/svelte/icons/save";
  import Loader from "@lucide/svelte/icons/loader";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import TrashIcon from "@lucide/svelte/icons/trash";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import XIcon from "@lucide/svelte/icons/x";
  import MoreVerticalIcon from "@lucide/svelte/icons/more-vertical";
  import CheckIcon from "@lucide/svelte/icons/check";
  import RefreshIcon from "@lucide/svelte/icons/refresh-cw";
  import AlertTriangleIcon from "@lucide/svelte/icons/alert-triangle";
  import FileTextIcon from "@lucide/svelte/icons/file-text";
  import type { PageProps } from "./$types";
  import type { MonitorRecord, IncidentRecord, IncidentCommentRecord } from "$lib/server/types/db.js";
  import { goto } from "$app/navigation";
  import { toast } from "svelte-sonner";
  import LocalTime from "$lib/components/LocalTime.svelte";
  import GC from "$lib/global-constants";
  import { t } from "$lib/stores/i18n";
  import { mode } from "mode-watcher";
  import { resolve } from "$app/paths";
  import clientResolver from "$lib/client/resolver.js";
  import { SveltePurify } from "@humanspeak/svelte-purify";

  import CodeMirror from "svelte-codemirror-editor";
  import { markdown } from "@codemirror/lang-markdown";
  import { githubLight, githubDark } from "@uiw/codemirror-theme-github";
  import mdToHTML from "$lib/marked";

  let { params }: PageProps = $props();
  const isNew = $derived(params.incident_id === "new");

  // Form state
  let loading = $state(true);
  let saving = $state(false);
  let error = $state<string | null>(null);

  // Incident data
  let incident = $state<{
    id: number;
    title: string;
    start_date_time: number;
    status: string;
    state: string;
    is_global: string;
    severity: string;
  }>({
    id: 0,
    title: "",
    start_date_time: Math.floor(Date.now() / 1000),
    status: "OPEN",
    state: GC.INVESTIGATING,
    is_global: "YES",
    severity: "NONE"
  });

  // The communication impact vocabulary (C2), worst first so the list reads the
  // way an operator picks: the common case for a new incident is at the top.
  // These are what customers read; the mechanical DOWN/DEGRADED/MAINTENANCE that
  // drives the timeline is derived from them on the server and is never chosen
  // here.
  const COMPONENT_IMPACTS: Array<{ value: string; label: string }> = [
    { value: "MAJOR_OUTAGE", label: "Major Outage" },
    { value: "PARTIAL_OUTAGE", label: "Partial Outage" },
    { value: "DEGRADED_PERFORMANCE", label: "Degraded Performance" },
    { value: "UNDER_MAINTENANCE", label: "Under Maintenance" },
    { value: "OPERATIONAL", label: "Operational" }
  ];

  // Customer impact, not the alert rule's severity. An alert-opened incident
  // arrives with this already mapped from the rule and an operator can correct it.
  const INCIDENT_SEVERITIES: Array<{ value: string; label: string }> = [
    { value: "NONE", label: "None" },
    { value: "MINOR", label: "Minor" },
    { value: "MAJOR", label: "Major" },
    { value: "CRITICAL", label: "Critical" },
    { value: "MAINTENANCE", label: "Maintenance" }
  ];

  const impactLabel = (value: string | null) => COMPONENT_IMPACTS.find((i) => i.value === value)?.label ?? "Unknown";
  const severityLabel = (value: string | null) => INCIDENT_SEVERITIES.find((s) => s.value === value)?.label ?? "None";

  // For datetime inputs (convert to/from local datetime string)
  let startDateTimeLocal = $state("");

  // First comment for new incidents
  let firstComment = $state("");

  // Comments for existing incidents
  let comments = $state<IncidentCommentRecord[]>([]);
  let loadingComments = $state(false);

  // Monitors
  let availableMonitors = $state<MonitorRecord[]>([]);
  let incidentMonitors = $state<Array<{ monitor_tag: string; component_impact: string }>>([]);
  let originalMonitors = $state<Array<{ monitor_tag: string; component_impact: string }>>([]);
  let addMonitorDialogOpen = $state(false);
  let selectedMonitorTag = $state("");
  let selectedMonitorImpact = $state("MAJOR_OUTAGE");
  let addingMonitor = $state(false);

  // Comment inline editing/adding
  let addingNewComment = $state(false);
  let editingCommentId = $state<number | null>(null);
  let commentText = $state<string>("");
  let commentState = $state<string>(GC.INVESTIGATING);
  let commentDateTime = $state<string>("");
  let savingComment = $state<boolean>(false);

  const states = [GC.INVESTIGATING, GC.IDENTIFIED, GC.MONITORING, GC.RESOLVED];

  // C4: start from a template.
  //
  // **Applying a template fills this form. It never creates anything.** The
  // Create button below is the same one a hand-written incident uses, so there is
  // exactly one write path and a future change to incident creation is made once.
  interface TemplateSummary {
    id: number;
    name: string;
    description: string | null;
    usage_count: number;
    default_severity: string | null;
    variables: Array<{
      key: string;
      label: string;
      type: string;
      required: boolean;
      default: string;
      options: string[];
    }>;
  }

  interface AppliedTemplate {
    incident: { title: string; severity: string | null; state: string | null; template_id: number };
    first_comment: string | null;
    components: Array<{ monitor_tag: string; component_impact: string }>;
    missing_required: string[];
    unresolved: string[];
  }

  let templates = $state<TemplateSummary[]>([]);
  let templateDialogOpen = $state(false);
  let selectedTemplate = $state<TemplateSummary | null>(null);
  let templateValues = $state<Record<string, string>>({});
  let preview = $state<AppliedTemplate | null>(null);
  let previewing = $state(false);
  // Recorded on the incident and counted after it is created, so the usage count
  // measures incidents opened rather than previews rendered.
  let appliedTemplateId = $state<number | null>(null);

  async function fetchTemplates() {
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "getIncidentTemplates", data: {} })
      });
      const result = await response.json();
      if (Array.isArray(result)) templates = result;
    } catch {
      // A missing template list must not break the create form around it.
    }
  }

  function openTemplate(template: TemplateSummary) {
    selectedTemplate = template;
    templateValues = Object.fromEntries(template.variables.map((v) => [v.key, v.default]));
    preview = null;
    void refreshPreview();
  }

  async function refreshPreview() {
    if (!selectedTemplate) return;
    previewing = true;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "applyIncidentTemplate",
          data: { id: selectedTemplate.id, values: templateValues }
        })
      });
      const result = await response.json();
      if (!result?.error) preview = result;
    } catch {
      // Leave the last good preview on screen rather than blanking it.
    } finally {
      previewing = false;
    }
  }

  /** Fills the form from the preview. Still creates nothing. */
  function useTemplate() {
    if (!preview) return;
    incident.title = preview.incident.title;
    if (preview.incident.severity) incident.severity = preview.incident.severity;
    if (preview.first_comment) firstComment = preview.first_comment;
    if (preview.components.length > 0) {
      incidentMonitors = preview.components.map((c) => ({
        monitor_tag: c.monitor_tag,
        component_impact: c.component_impact
      }));
    }
    appliedTemplateId = preview.incident.template_id;
    templateDialogOpen = false;
    selectedTemplate = null;
    toast.success("Template applied. Review it and create the incident.");
  }

  // C2c: the response timeline and the durations derived from it.
  interface IncidentMetrics {
    timestamps: {
      start_date_time: number;
      end_date_time: number | null;
      detected_at: number | null;
      acknowledged_at: number | null;
      acknowledged_by_user_id: number | null;
      identified_at: number | null;
      mitigated_at: number | null;
      resolved_at: number | null;
    };
    durations: {
      impact_started_at: number | null;
      mttd: number | null;
      mtta: number | null;
      mttr: number | null;
      time_to_identify: number | null;
      time_to_mitigate: number | null;
      basis: "ALERT" | "REPORTED";
    };
  }

  let metrics = $state<IncidentMetrics | null>(null);
  let loadingMetrics = $state(false);
  let acknowledging = $state(false);
  let publishing = $state(false);
  let recomputing = $state(false);

  /**
   * Whether anything this recompute can actually derive is still missing.
   *
   * `acknowledged_at` is deliberately not counted: it records that a human took
   * ownership, no historical source for it exists, and the backfill never fills
   * it. Including it would leave the button on screen permanently for every
   * incident nobody acknowledged, promising work it cannot do.
   */
  const recomputableMissing = $derived(
    metrics !== null &&
      metrics !== undefined &&
      (metrics.timestamps.detected_at === null ||
        metrics.timestamps.identified_at === null ||
        metrics.timestamps.mitigated_at === null ||
        metrics.timestamps.resolved_at === null)
  );

  /**
   * Seconds as something a human reads at a glance.
   *
   * Null renders as an em-free dash placeholder rather than "0s", because the
   * difference between "nobody acknowledged this" and "somebody acknowledged it
   * instantly" is the entire value of the number.
   */
  function formatDuration(seconds: number | null): string {
    if (seconds === null || seconds === undefined) return "-";
    if (seconds < 60) return `${seconds}s`;
    const m = Math.floor(seconds / 60);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    const rm = m % 60;
    if (h < 24) return rm === 0 ? `${h}h` : `${h}h ${rm}m`;
    const d = Math.floor(h / 24);
    const rh = h % 24;
    return rh === 0 ? `${d}d` : `${d}d ${rh}h`;
  }

  // Convert timestamp to local datetime string for input (YYYY-MM-DDTHH:MM format)
  function timestampToLocalDatetime(ts: number): string {
    const date = new Date(ts * 1000);
    // Format as YYYY-MM-DDTHH:MM in local time
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    const hours = String(date.getHours()).padStart(2, "0");
    const minutes = String(date.getMinutes()).padStart(2, "0");
    return `${year}-${month}-${day}T${hours}:${minutes}`;
  }

  // Convert local datetime string to timestamp (stores as UTC)
  function localDatetimeToTimestamp(datetime: string): number {
    if (!datetime) return Math.floor(Date.now() / 1000);
    const date = new Date(datetime);
    return Math.floor(date.getTime() / 1000);
  }

  // Sync datetime inputs with incident state
  $effect(() => {
    if (incident.start_date_time) {
      startDateTimeLocal = timestampToLocalDatetime(incident.start_date_time);
    }
  });

  // Update incident timestamps when inputs change
  function handleStartDateChange(e: Event) {
    const target = e.target as HTMLInputElement;
    startDateTimeLocal = target.value;
    incident.start_date_time = localDatetimeToTimestamp(target.value);
  }

  // Validation
  const isValid = $derived(incident.title.trim() !== "" && incident.start_date_time > 0);

  // Fetch incident data
  async function fetchIncident() {
    if (isNew) {
      loading = false;
      return;
    }

    loading = true;
    error = null;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "getIncident", data: { incident_id: parseInt(params.incident_id) } })
      });
      const result = await response.json();
      if (result.error) {
        error = result.error;
      } else if (result) {
        incident = {
          id: result.id,
          title: result.title,
          start_date_time: result.start_date_time,
          status: result.status,
          state: result.state,
          is_global: result.is_global || "YES",
          severity: result.severity || "NONE"
        };
        // Fetch comments and monitors
        await Promise.all([fetchComments(), fetchIncidentMonitors(), fetchMetrics()]);
      } else {
        error = "Incident not found";
      }
    } catch (e) {
      error = e instanceof Error ? e.message : "Failed to fetch incident";
    } finally {
      loading = false;
    }
  }

  // C2c: the lifecycle timestamps and the durations. Its own action because the
  // true-outage-start walk scans up to a day of samples per attached monitor,
  // and `getIncident` runs on every repaint of the editor.
  async function fetchMetrics() {
    if (isNew) return;
    loadingMetrics = true;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "getIncidentMetrics", data: { incident_id: parseInt(params.incident_id) } })
      });
      const result = await response.json();
      if (!result.error) metrics = result;
    } catch {
      // A missing metrics panel must never break the editor around it.
    } finally {
      loadingMetrics = false;
    }
  }

  async function acknowledgeIncident() {
    acknowledging = true;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "acknowledgeIncident", data: { id: parseInt(params.incident_id) } })
      });
      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
        return;
      }
      toast.success("Incident acknowledged");
      await fetchMetrics();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to acknowledge incident");
    } finally {
      acknowledging = false;
    }
  }

  // KENER-159. A draft reaches the status page, webhooks and subscribers only from here.
  async function publishIncident() {
    publishing = true;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "publishIncident", data: { id: parseInt(params.incident_id) } })
      });
      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
        return;
      }
      toast.success($t("Published"));
      incident.status = GC.OPEN;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      publishing = false;
    }
  }

  /**
   * KENER-150. Recompute this incident's lifecycle timestamps from the evidence.
   *
   * The backfill only ever ran inside a migration, and migrations run before
   * seeds, so on a fresh install it swept an empty table and was marked done for
   * ever. This is the operator's way out of a timeline reading "Not recorded"
   * without going to a shell. Safe to press repeatedly: it only fills columns
   * that are currently NULL, so it can never overwrite a live stamp.
   */
  async function recomputeTimeline() {
    recomputing = true;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "recomputeIncidentTimeline", data: { id: parseInt(params.incident_id) } })
      });
      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
        return;
      }
      // Naming the count matters: "nothing to recompute" and "recovered four
      // timestamps" are very different answers to the same press, and a generic
      // success message would leave the operator unable to tell them apart.
      const filled = result.filled ?? 0;
      if (filled === 0) {
        toast.info("Nothing left to recompute: no evidence for the missing timestamps");
      } else {
        toast.success(`Recovered ${filled} timestamp${filled === 1 ? "" : "s"}`);
      }
      await fetchMetrics();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to recompute the timeline");
    } finally {
      recomputing = false;
    }
  }

  // Fetch comments
  async function fetchComments() {
    if (isNew) return;
    loadingComments = true;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "getComments", data: { incident_id: parseInt(params.incident_id) } })
      });
      const result = await response.json();
      if (!result.error) {
        comments = result;
      }
    } catch {
      // Ignore errors
    } finally {
      loadingComments = false;
    }
  }

  // Fetch incident monitors
  async function fetchIncidentMonitors() {
    if (isNew) return;
    try {
      // We get monitors from the getIncident response - need to fetch full incident data
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "getIncidents",
          data: { page: 1, limit: 100, filter: { status: "ALL" } }
        })
      });
      const result = await response.json();
      if (!result.error && result.incidents) {
        const found = result.incidents.find((i: any) => i.id === parseInt(params.incident_id));
        if (found && found.monitors) {
          incidentMonitors = found.monitors.map((m: any) => ({
            monitor_tag: m.tag || m.monitor_tag,
            component_impact: m.component_impact || "MAJOR_OUTAGE"
          }));
          // Store original monitors to compare on save
          originalMonitors = [...incidentMonitors];
        }
      }
    } catch {
      // Ignore errors
    }
  }

  // Fetch available monitors
  async function fetchAvailableMonitors() {
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "getMonitors", data: { status: "ACTIVE" } })
      });
      const result = await response.json();
      if (!result.error) {
        availableMonitors = result;
      }
    } catch {
      // Ignore errors
    }
  }

  // Save incident (create or update)
  async function saveIncident() {
    if (!isValid) return;
    saving = true;
    error = null;

    try {
      if (isNew) {
        // Create new incident
        const response = await fetch(clientResolver(resolve, "/manage/api"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "createIncident",
            data: {
              title: incident.title,
              start_date_time: incident.start_date_time,
              end_date_time: null,
              status: "OPEN",
              state: GC.INVESTIGATING,
              incident_type: GC.INCIDENT,
              is_global: incident.is_global,
              severity: incident.severity,
              // C4. The only trace a template leaves on the incident it produced.
              template_id: appliedTemplateId
            }
          })
        });
        const result = await response.json();
        if (result.error) {
          toast.error(result.error);
        } else {
          const incidentId = result.incident_id;

          // Counted here rather than when the preview rendered, so the number
          // says what people reach for during an outage rather than who was
          // browsing.
          if (appliedTemplateId !== null) {
            await fetch(clientResolver(resolve, "/manage/api"), {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "noteIncidentTemplateUsed", data: { id: appliedTemplateId } })
            });
          }

          // Add monitors
          for (const monitor of incidentMonitors) {
            await fetch(clientResolver(resolve, "/manage/api"), {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "addMonitor",
                data: {
                  incident_id: incidentId,
                  monitor_tag: monitor.monitor_tag,
                  component_impact: monitor.component_impact
                }
              })
            });
          }

          // Add first comment if provided
          if (firstComment.trim()) {
            await fetch(clientResolver(resolve, "/manage/api"), {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "addComment",
                data: {
                  incident_id: incidentId,
                  comment: firstComment,
                  state: GC.INVESTIGATING,
                  commented_at: incident.start_date_time
                }
              })
            });
          }
          toast.success("Incident created successfully");
          goto(clientResolver(resolve, `/manage/app/incidents/${incidentId}`));
        }
      } else {
        // Update existing incident
        const response = await fetch(clientResolver(resolve, "/manage/api"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "updateIncident",
            data: {
              id: incident.id,
              title: incident.title,
              start_date_time: incident.start_date_time,
              end_date_time: null,
              status: "OPEN",
              is_global: incident.is_global,
              severity: incident.severity
            }
          })
        });
        const result = await response.json();
        if (result.error) {
          toast.error(result.error);
        } else {
          // Sync monitors - find added, removed, and changed
          const originalTags = originalMonitors.map((m) => m.monitor_tag);
          const currentTags = incidentMonitors.map((m) => m.monitor_tag);

          // Monitors to add (in current but not in original)
          const toAdd = incidentMonitors.filter((m) => !originalTags.includes(m.monitor_tag));
          // Monitors to remove (in original but not in current)
          const toRemove = originalMonitors.filter((m) => !currentTags.includes(m.monitor_tag));
          // Monitors with changed impact (in both but impact is different)
          const toUpdate = incidentMonitors.filter((m) => {
            const original = originalMonitors.find((o) => o.monitor_tag === m.monitor_tag);
            return original && original.component_impact !== m.component_impact;
          });

          // Add new monitors
          for (const monitor of toAdd) {
            await fetch(clientResolver(resolve, "/manage/api"), {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "addMonitor",
                data: {
                  incident_id: incident.id,
                  monitor_tag: monitor.monitor_tag,
                  component_impact: monitor.component_impact
                }
              })
            });
          }

          // Update monitors with changed impact
          for (const monitor of toUpdate) {
            await fetch(clientResolver(resolve, "/manage/api"), {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "addMonitor",
                data: {
                  incident_id: incident.id,
                  monitor_tag: monitor.monitor_tag,
                  component_impact: monitor.component_impact
                }
              })
            });
          }

          // Remove deleted monitors
          for (const monitor of toRemove) {
            await fetch(clientResolver(resolve, "/manage/api"), {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "removeMonitor",
                data: {
                  incident_id: incident.id,
                  monitor_tag: monitor.monitor_tag
                }
              })
            });
          }

          // Update originalMonitors to reflect current state
          originalMonitors = [...incidentMonitors];

          toast.success("Changes saved successfully");
        }
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to save");
    } finally {
      saving = false;
    }
  }

  // Add monitor to incident
  async function addMonitorToIncident() {
    if (!selectedMonitorTag || !incident.id) return;
    addingMonitor = true;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "addMonitor",
          data: {
            incident_id: incident.id,
            monitor_tag: selectedMonitorTag,
            component_impact: selectedMonitorImpact
          }
        })
      });
      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
      } else {
        toast.success("Monitor added to incident");
        await fetchIncidentMonitors();
        addMonitorDialogOpen = false;
        selectedMonitorTag = "";
        selectedMonitorImpact = "DOWN";
      }
    } catch (e) {
      toast.error("Failed to add monitor");
    } finally {
      addingMonitor = false;
    }
  }

  // Remove monitor from incident
  async function removeMonitorFromIncident(monitorTag: string) {
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "removeMonitor",
          data: {
            incident_id: incident.id,
            monitor_tag: monitorTag
          }
        })
      });
      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
      } else {
        toast.success("Monitor removed from incident");
        await fetchIncidentMonitors();
      }
    } catch {
      toast.error("Failed to remove monitor");
    }
  }

  // Start editing a comment (inline)
  function startEditComment(comment: IncidentCommentRecord) {
    editingCommentId = comment.id;
    commentText = comment.comment;
    commentState = comment.state;
    commentDateTime = timestampToLocalDatetime(comment.commented_at);
  }

  // Cancel editing
  function cancelEditComment() {
    editingCommentId = null;
    commentText = "";
    commentState = incident.state;
    commentDateTime = "";
  }

  // Start adding new comment (inline)
  function startAddComment() {
    addingNewComment = true;
    editingCommentId = null;
    commentText = "";
    commentState = incident.state;
    commentDateTime = timestampToLocalDatetime(Math.floor(Date.now() / 1000));
  }

  // Cancel adding new comment
  function cancelAddComment() {
    addingNewComment = false;
    commentText = "";
    commentState = incident.state;
    commentDateTime = "";
  }

  // Save comment (add or edit)
  async function saveComment() {
    if (!commentText.trim()) return;
    savingComment = true;
    try {
      if (editingCommentId !== null) {
        // Update existing comment
        const response = await fetch(clientResolver(resolve, "/manage/api"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "updateComment",
            data: {
              incident_id: incident.id,
              comment_id: editingCommentId,
              comment: commentText,
              state: commentState,
              commented_at: localDatetimeToTimestamp(commentDateTime)
            }
          })
        });
        const result = await response.json();
        if (result.error) {
          toast.error(result.error);
        } else {
          toast.success("Update saved");
          await fetchComments();
          await fetchIncident();
          cancelEditComment();
        }
      } else {
        // Add new comment
        const response = await fetch(clientResolver(resolve, "/manage/api"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "addComment",
            data: {
              incident_id: incident.id,
              comment: commentText,
              state: commentState,
              commented_at: localDatetimeToTimestamp(commentDateTime)
            }
          })
        });
        const result = await response.json();
        if (result.error) {
          toast.error(result.error);
        } else {
          toast.success("Update added");
          await fetchComments();
          await fetchIncident();
          cancelAddComment();
        }
      }
    } catch {
      toast.error("Failed to save update");
    } finally {
      savingComment = false;
    }
  }

  // Delete comment
  async function deleteComment(commentId: number) {
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "deleteComment",
          data: {
            incident_id: incident.id,
            comment_id: commentId
          }
        })
      });
      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
      } else {
        toast.success("Update deleted");
        await fetchComments();
      }
    } catch {
      toast.error("Failed to delete update");
    }
  }

  // Add monitor to list (for new incidents, just adds to local array)
  function addMonitorToList() {
    if (!selectedMonitorTag) return;
    incidentMonitors = [
      ...incidentMonitors,
      { monitor_tag: selectedMonitorTag, component_impact: selectedMonitorImpact }
    ];
    addMonitorDialogOpen = false;
    selectedMonitorTag = "";
    selectedMonitorImpact = "MAJOR_OUTAGE";
  }

  // Remove monitor from list (for new incidents)
  function removeMonitorFromList(monitorTag: string) {
    incidentMonitors = incidentMonitors.filter((m) => m.monitor_tag !== monitorTag);
  }

  // Update monitor impact in list
  function updateMonitorImpact(monitorTag: string, newImpact: string) {
    incidentMonitors = incidentMonitors.map((m) =>
      m.monitor_tag === monitorTag ? { ...m, component_impact: newImpact } : m
    );
  }

  // Get state badge variant
  function getStateBadgeVariant(state: string): "default" | "secondary" | "destructive" | "outline" {
    switch (state) {
      case GC.RESOLVED:
        return "default";
      case GC.MONITORING:
        return "secondary";
      case GC.IDENTIFIED:
        return "outline";
      case GC.INVESTIGATING:
      default:
        return "destructive";
    }
  }

  // Get impact badge variant
  function getImpactBadgeVariant(impact: string | null): "default" | "secondary" | "destructive" | "outline" {
    switch (impact) {
      case "MAJOR_OUTAGE":
        return "destructive";
      case "PARTIAL_OUTAGE":
      case "DEGRADED_PERFORMANCE":
        return "secondary";
      case "UNDER_MAINTENANCE":
        return "outline";
      default:
        return "default";
    }
  }

  // Get monitor name by tag
  function getMonitorName(tag: string): string {
    const monitor = availableMonitors.find((m) => m.tag === tag);
    return monitor?.name || tag;
  }

  // Get unassigned monitors
  const unassignedMonitors = $derived(
    availableMonitors.filter((m) => !incidentMonitors.some((im) => im.monitor_tag === m.tag))
  );

  // Delete incident
  let deleteDialogOpen = $state(false);
  let deleteConfirmText = $state("");
  let deleting = $state(false);
  const deleteConfirmPhrase = $derived(`delete incident ${params.incident_id}`);
  const deleteConfirmed = $derived(deleteConfirmText === deleteConfirmPhrase);

  async function deleteIncident() {
    if (!deleteConfirmed) return;
    deleting = true;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "deleteIncident",
          data: { incident_id: parseInt(params.incident_id) }
        })
      });
      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
      } else {
        toast.success("Incident deleted successfully");
        window.location.replace(clientResolver(resolve, "/manage/app/incidents"));
      }
    } catch {
      toast.error("Failed to delete incident");
    } finally {
      deleting = false;
    }
  }

  $effect(() => {
    fetchIncident();
    fetchAvailableMonitors();
    // Only on the create form: a template is something you start from, never
    // something you apply to an incident that already exists and already has
    // customers reading it.
    if (isNew) fetchTemplates();
  });
</script>

<div class="container space-y-6 py-6">
  <!-- Breadcrumb -->
  <div class="flex justify-between gap-2">
    <Breadcrumb.Root>
      <Breadcrumb.List>
        <Breadcrumb.Item>
          <Breadcrumb.Link href={clientResolver(resolve, "/manage/app/incidents")}>Incidents</Breadcrumb.Link>
        </Breadcrumb.Item>
        <Breadcrumb.Separator />
        <Breadcrumb.Item>
          <Breadcrumb.Page>{isNew ? "New Incident" : `Edit Incident #${params.incident_id}`}</Breadcrumb.Page>
        </Breadcrumb.Item>
      </Breadcrumb.List>
    </Breadcrumb.Root>
    <div class="flex gap-2">
      {#if isNew && templates.length > 0}
        <Button variant="outline" size="sm" onclick={() => (templateDialogOpen = true)}>
          <FileTextIcon class="size-4" />
          Start from template
        </Button>
      {/if}
      {#if !isNew}
        <Button
          variant="outline"
          size="sm"
          href={clientResolver(resolve, `/manage/app/incidents/${params.incident_id}/postmortem`)}
        >
          <FileTextIcon class="size-4" />
          Postmortem
        </Button>
        {#if incident.status === GC.DRAFT}
          <Button size="sm" onclick={publishIncident} disabled={publishing}>
            {#if publishing}<Spinner class="size-4" />{/if}
            {$t("Publish")}
          </Button>
        {:else}
          <Button
            variant="outline"
            target="_blank"
            size="sm"
            href={clientResolver(resolve, `/incidents/${params.incident_id}`)}
          >
            View
          </Button>
        {/if}
        <Dialog.Root bind:open={deleteDialogOpen} onOpenChange={() => (deleteConfirmText = "")}>
          <Dialog.Trigger>
            {#snippet child({ props })}
              <Button {...props} variant="destructive" size="sm">
                <TrashIcon class="size-4" />
                Delete
              </Button>
            {/snippet}
          </Dialog.Trigger>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Delete Incident</Dialog.Title>
              <Dialog.Description>
                This action cannot be undone. This will permanently delete the incident, its updates, and remove all
                associated monitor links.
              </Dialog.Description>
            </Dialog.Header>
            <div class="space-y-4 py-4">
              <div class="flex flex-col gap-2">
                <Label>Type <span class="font-mono font-semibold">{deleteConfirmPhrase}</span> to confirm</Label>
                <Input bind:value={deleteConfirmText} placeholder={deleteConfirmPhrase} />
              </div>
            </div>
            <Dialog.Footer>
              <Button variant="outline" onclick={() => (deleteDialogOpen = false)}>Cancel</Button>
              <Button variant="destructive" onclick={deleteIncident} disabled={!deleteConfirmed || deleting}>
                {#if deleting}
                  <Loader class="size-4 animate-spin" />
                {/if}
                Delete Incident
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Root>
      {/if}
    </div>
  </div>

  {#if loading}
    <div class="flex items-center justify-center py-12">
      <Spinner class="size-8" />
    </div>
  {:else if error}
    <Card.Root class="border-destructive">
      <Card.Content class="pt-6">
        <div class="flex items-center gap-2">
          <AlertTriangleIcon class="text-destructive size-5" />
          <p class="text-destructive">{error}</p>
        </div>
      </Card.Content>
    </Card.Root>
  {:else}
    <!-- Incident Details -->
    <Card.Root>
      <Card.Header>
        <Card.Title>{isNew ? "Create New Incident" : "Incident Details"}</Card.Title>
        <Card.Description>
          {#if isNew}
            Create a new incident to track
          {:else}
            Edit incident details and manage updates
          {/if}
        </Card.Description>
      </Card.Header>
      <Card.Content class="space-y-6">
        <!-- Status badges (only for existing) -->
        {#if !isNew}
          <div class="flex items-center gap-2">
            <Badge
              variant="outline"
              class="text-{incident.state.toLowerCase()} border-{incident.state.toLowerCase()} font-semibold"
              >{incident.state}</Badge
            >
          </div>
        {/if}

        <!-- Title -->
        <div class="flex flex-col gap-2">
          <Label for="incident-title">Title <span class="text-destructive">*</span></Label>
          <Input id="incident-title" bind:value={incident.title} placeholder="Brief description of the incident" />
        </div>

        <!-- Start Date/Time -->
        <div class="flex flex-col gap-2">
          <Label for="incident-start">Start Date/Time <span class="text-destructive">*</span></Label>
          <Input
            id="incident-start"
            type="datetime-local"
            value={startDateTimeLocal}
            onchange={handleStartDateChange}
          />
          <p class="text-muted-foreground text-xs">Enter time in your local timezone. It will be stored as UTC.</p>
        </div>

        <!-- Severity -->
        <div class="flex flex-col gap-2">
          <Label>Severity</Label>
          <Select.Root
            type="single"
            value={incident.severity}
            onValueChange={(v) => {
              if (v) incident.severity = v;
            }}
          >
            <Select.Trigger class="w-full">{severityLabel(incident.severity)}</Select.Trigger>
            <Select.Content>
              {#each INCIDENT_SEVERITIES as severity (severity.value)}
                <Select.Item value={severity.value}>{severity.label}</Select.Item>
              {/each}
            </Select.Content>
          </Select.Root>
          <p class="text-muted-foreground text-xs">
            How badly customers are affected. Separate from an alert rule's severity: an incident opened by an alert
            starts from the rule and you can change it here.
          </p>
        </div>

        <!-- Global Visibility -->
        <div class="flex items-center justify-between rounded-md border p-3">
          <div class="flex flex-col gap-1">
            <Label for="is-global">Global Incident</Label>
            <p class="text-muted-foreground text-xs">When enabled, this incident will be visible on all status pages</p>
          </div>
          <Switch
            id="is-global"
            checked={incident.is_global === "YES"}
            onCheckedChange={(checked) => {
              incident.is_global = checked ? "YES" : "NO";
            }}
          />
        </div>

        <!-- First Comment (only for new) -->
        {#if isNew}
          <div class="flex flex-col gap-2">
            <Label for="first-comment">Initial Update (Optional)</Label>
            <div class="overflow-hidden rounded-md border">
              <CodeMirror
                bind:value={firstComment}
                lang={markdown()}
                theme={mode.current === "dark" ? githubDark : githubLight}
                styles={{
                  "&": {
                    width: "100%",
                    maxWidth: "100%",
                    height: "160px"
                  }
                }}
              />
            </div>
            <p class="text-muted-foreground text-xs">
              Supports Markdown. This will be added as the first update for this incident.
            </p>
          </div>
        {/if}

        <!-- Affected Monitors (for both new and existing incidents) -->
        <div class="flex flex-col gap-2">
          <div class="flex items-center justify-between">
            <Label>Affected Monitors (Optional)</Label>
            <Dialog.Root bind:open={addMonitorDialogOpen}>
              <Dialog.Trigger>
                {#snippet child({ props })}
                  <Button {...props} size="sm" variant="outline" disabled={unassignedMonitors.length === 0}>
                    <PlusIcon class="size-4" />
                    Add Monitor
                  </Button>
                {/snippet}
              </Dialog.Trigger>
              <Dialog.Content>
                <Dialog.Header>
                  <Dialog.Title>Add Affected Monitor</Dialog.Title>
                  <Dialog.Description>Select a monitor and its impact level</Dialog.Description>
                </Dialog.Header>
                <div class="space-y-4 py-4">
                  <div class="flex flex-col gap-2">
                    <Label>Monitor</Label>
                    <Select.Root
                      type="single"
                      value={selectedMonitorTag}
                      onValueChange={(v) => {
                        if (v) selectedMonitorTag = v;
                      }}
                    >
                      <Select.Trigger class="w-full">
                        {selectedMonitorTag ? getMonitorName(selectedMonitorTag) : "Select a monitor"}
                      </Select.Trigger>
                      <Select.Content>
                        {#each unassignedMonitors as monitor}
                          <Select.Item value={monitor.tag}>{monitor.name}</Select.Item>
                        {/each}
                      </Select.Content>
                    </Select.Root>
                  </div>
                  <div class="flex flex-col gap-2">
                    <Label>Impact Level</Label>
                    <Select.Root
                      type="single"
                      value={selectedMonitorImpact}
                      onValueChange={(v) => {
                        if (v) selectedMonitorImpact = v;
                      }}
                    >
                      <Select.Trigger class="w-full">
                        {impactLabel(selectedMonitorImpact)}
                      </Select.Trigger>
                      <Select.Content>
                        {#each COMPONENT_IMPACTS as impact (impact.value)}
                          <Select.Item value={impact.value}>{impact.label}</Select.Item>
                        {/each}
                      </Select.Content>
                    </Select.Root>
                  </div>
                </div>
                <Dialog.Footer>
                  <Button variant="outline" onclick={() => (addMonitorDialogOpen = false)}>Cancel</Button>
                  <Button onclick={addMonitorToList} disabled={!selectedMonitorTag}>Add Monitor</Button>
                </Dialog.Footer>
              </Dialog.Content>
            </Dialog.Root>
          </div>
          {#if incidentMonitors.length === 0}
            <p class="text-muted-foreground text-sm">No monitors selected</p>
          {:else}
            <div class="space-y-2">
              {#each incidentMonitors as monitor}
                <div class="flex items-center justify-between rounded-md border p-3">
                  <div class="flex items-center gap-3">
                    <span class="font-medium">{getMonitorName(monitor.monitor_tag)}</span>
                    <Badge variant={getImpactBadgeVariant(monitor.component_impact)} class="font-semibold">
                      {impactLabel(monitor.component_impact)}
                    </Badge>
                  </div>
                  <DropdownMenu.Root>
                    <DropdownMenu.Trigger>
                      {#snippet child({ props })}
                        <Button {...props} variant="ghost" size="icon">
                          <MoreVerticalIcon class="size-4" />
                        </Button>
                      {/snippet}
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Content align="end">
                      <DropdownMenu.Label>Update Impact</DropdownMenu.Label>
                      <DropdownMenu.Group>
                        {#each COMPONENT_IMPACTS as impact (impact.value)}
                          <DropdownMenu.Item
                            class="cursor-pointer"
                            onclick={() => updateMonitorImpact(monitor.monitor_tag, impact.value)}
                          >
                            <span class="flex items-center gap-2">
                              {#if monitor.component_impact === impact.value}
                                <CheckIcon class="size-4" />
                              {:else}
                                <span class="size-4"></span>
                              {/if}
                              {impact.label}
                            </span>
                          </DropdownMenu.Item>
                        {/each}
                      </DropdownMenu.Group>
                      <DropdownMenu.Separator />
                      <DropdownMenu.Item
                        class="text-destructive cursor-pointer"
                        onclick={() => removeMonitorFromList(monitor.monitor_tag)}
                      >
                        <TrashIcon class="size-4" />
                        Remove
                      </DropdownMenu.Item>
                    </DropdownMenu.Content>
                  </DropdownMenu.Root>
                </div>
              {/each}
            </div>
          {/if}
        </div>
      </Card.Content>
      <Card.Footer class="flex justify-end">
        <Button onclick={saveIncident} disabled={saving || !isValid}>
          {#if saving}
            <Loader class="size-4 animate-spin" />
          {:else}
            <SaveIcon class="size-4" />
          {/if}
          {isNew ? "Create Incident" : "Save Changes"}
        </Button>
      </Card.Footer>
    </Card.Root>

    <!-- C2c: response timeline and the durations derived from it -->
    {#if !isNew}
      <Card.Root>
        <Card.Header>
          <div class="flex items-center justify-between">
            <div>
              <Card.Title>Response Timeline</Card.Title>
              <Card.Description>
                When this incident moved, and how long each step took. Nothing here is stored as a metric: the durations
                are computed from the timestamps every time this panel is opened.
              </Card.Description>
            </div>
            {#if metrics && metrics.timestamps.acknowledged_at === null}
              <Button size="sm" variant="outline" onclick={acknowledgeIncident} disabled={acknowledging}>
                {#if acknowledging}
                  <Loader class="size-4 animate-spin" />
                {:else}
                  <CheckIcon class="size-4" />
                {/if}
                Acknowledge
              </Button>
            {/if}
            <!--
              KENER-150. Shown only while something is actually missing, and
              acknowledged_at is excluded from that test on purpose: it has no
              historical source and this never fills it, so counting it would
              leave the button on the screen for ever with nothing to do.
            -->
            {#if metrics && recomputableMissing}
              <Button size="sm" variant="outline" onclick={recomputeTimeline} disabled={recomputing}>
                {#if recomputing}
                  <Loader class="size-4 animate-spin" />
                {:else}
                  <RefreshIcon class="size-4" />
                {/if}
                Recompute
              </Button>
            {/if}
          </div>
        </Card.Header>
        <Card.Content>
          {#if loadingMetrics}
            <div class="flex justify-center py-6"><Spinner /></div>
          {:else if !metrics}
            <p class="text-muted-foreground text-sm">Response timings are unavailable for this incident.</p>
          {:else}
            <div class="grid gap-6 md:grid-cols-2">
              <div class="space-y-2">
                <h4 class="text-sm font-medium">Timeline</h4>
                <dl class="divide-border divide-y text-sm">
                  {#each [{ label: "Impact started", value: metrics.durations.impact_started_at }, { label: "Detected", value: metrics.timestamps.detected_at }, { label: "Acknowledged", value: metrics.timestamps.acknowledged_at }, { label: "Identified", value: metrics.timestamps.identified_at }, { label: "Mitigated", value: metrics.timestamps.mitigated_at }, { label: "Resolved", value: metrics.timestamps.resolved_at }] as row (row.label)}
                    <div class="flex items-center justify-between py-1.5">
                      <dt class="text-muted-foreground">{row.label}</dt>
                      <dd>
                        {#if row.value === null}
                          <span class="text-muted-foreground">Not recorded</span>
                        {:else}
                          <LocalTime value={row.value} format="MMM d, yyyy HH:mm" />
                        {/if}
                      </dd>
                    </div>
                  {/each}
                </dl>
              </div>

              <div class="space-y-2">
                <h4 class="text-sm font-medium">Durations</h4>
                <dl class="divide-border divide-y text-sm">
                  {#each [{ label: "Time to detect", value: metrics.durations.mttd, hint: "Detection minus the first non-UP minute the monitors saw" }, { label: "Time to acknowledge", value: metrics.durations.mtta, hint: "How long until a person took it" }, { label: "Time to identify", value: metrics.durations.time_to_identify, hint: "Until the incident entered Identified" }, { label: "Time to mitigate", value: metrics.durations.time_to_mitigate, hint: "Until the incident entered Monitoring" }, { label: "Time to resolve", value: metrics.durations.mttr, hint: "From detection to resolution" }] as row (row.label)}
                    <div class="py-1.5">
                      <div class="flex items-center justify-between">
                        <dt class="text-muted-foreground">{row.label}</dt>
                        <dd class="font-medium">{formatDuration(row.value)}</dd>
                      </div>
                      <p class="text-muted-foreground/70 text-xs">{row.hint}</p>
                    </div>
                  {/each}
                </dl>
                <p class="text-muted-foreground text-xs">
                  {#if metrics.durations.basis === "ALERT"}
                    Measured from the moment a monitor observed the problem.
                  {:else}
                    Measured from the start time entered on this incident. Nothing detected it automatically, so there
                    is no detection lag to report.
                  {/if}
                </p>
              </div>
            </div>
          {/if}
        </Card.Content>
      </Card.Root>
    {/if}

    <!-- Updates/Comments (only for existing incidents) -->
    {#if !isNew}
      <Card.Root>
        <Card.Header>
          <div class="flex items-center justify-between">
            <div>
              <Card.Title>Updates</Card.Title>
              <Card.Description>Timeline of status updates for this incident</Card.Description>
            </div>
            {#if !addingNewComment}
              <Button size="sm" onclick={startAddComment}>
                <PlusIcon class="size-4" />
                Add Update
              </Button>
            {/if}
          </div>
        </Card.Header>
        <Card.Content>
          <!-- Add new comment inline form -->
          {#if addingNewComment}
            <div class="mb-4 space-y-4 rounded-md border p-4">
              <div class="flex flex-col gap-2">
                <Label>Update Message</Label>
                <div class="overflow-hidden rounded-md border">
                  <CodeMirror
                    bind:value={commentText}
                    lang={markdown()}
                    theme={mode.current === "dark" ? githubDark : githubLight}
                    styles={{
                      "&": {
                        width: "100%",
                        maxWidth: "100%",
                        height: "120px"
                      }
                    }}
                  />
                </div>
                <p class="text-muted-foreground text-xs">Supports Markdown formatting</p>
              </div>
              <div class="grid grid-cols-2 gap-4">
                <div class="flex flex-col gap-2">
                  <Label>State</Label>
                  <Select.Root
                    type="single"
                    value={commentState}
                    onValueChange={(v) => {
                      if (v) commentState = v;
                    }}
                  >
                    <Select.Trigger class="w-full">{commentState}</Select.Trigger>
                    <Select.Content>
                      {#each states as state}
                        <Select.Item value={state}>{state}</Select.Item>
                      {/each}
                    </Select.Content>
                  </Select.Root>
                </div>
                <div class="flex flex-col gap-2">
                  <Label>Date/Time</Label>
                  <Input type="datetime-local" bind:value={commentDateTime} />
                </div>
              </div>
              <div class="flex justify-end gap-2">
                <Button variant="outline" size="sm" onclick={cancelAddComment}>Cancel</Button>
                <Button size="sm" onclick={saveComment} disabled={!commentText.trim() || savingComment}>
                  {#if savingComment}
                    <Loader class="size-4 animate-spin" />
                  {/if}
                  Add Update
                </Button>
              </div>
            </div>
          {/if}

          {#if loadingComments}
            <div class="flex justify-center py-4">
              <Spinner class="size-6" />
            </div>
          {:else if comments.length === 0 && !addingNewComment}
            <p class="text-muted-foreground py-4 text-center text-sm">No updates yet</p>
          {:else}
            <div class="space-y-4">
              {#each comments as comment (comment.id)}
                <div class="rounded-md border p-4">
                  {#if editingCommentId === comment.id}
                    <!-- Inline edit mode -->
                    <div class="space-y-4">
                      <div class="flex flex-col gap-2">
                        <Label>Update Message</Label>
                        <div class="overflow-hidden rounded-md border">
                          <CodeMirror
                            bind:value={commentText}
                            lang={markdown()}
                            theme={mode.current === "dark" ? githubDark : githubLight}
                            styles={{
                              "&": {
                                width: "100%",
                                maxWidth: "100%",
                                height: "120px"
                              }
                            }}
                          />
                        </div>
                        <p class="text-muted-foreground text-xs">Supports Markdown formatting</p>
                      </div>
                      <div class="grid grid-cols-2 gap-4">
                        <div class="flex flex-col gap-2">
                          <Label>State</Label>
                          <Select.Root
                            type="single"
                            value={commentState}
                            onValueChange={(v) => {
                              if (v) commentState = v;
                            }}
                          >
                            <Select.Trigger class="w-full">{commentState}</Select.Trigger>
                            <Select.Content>
                              {#each states as state}
                                <Select.Item value={state}>{state}</Select.Item>
                              {/each}
                            </Select.Content>
                          </Select.Root>
                        </div>
                        <div class="flex flex-col gap-2">
                          <Label>Date/Time</Label>
                          <Input type="datetime-local" bind:value={commentDateTime} />
                        </div>
                      </div>
                      <div class="flex justify-end gap-2">
                        <Button variant="outline" size="sm" onclick={cancelEditComment}>Cancel</Button>
                        <Button size="sm" onclick={saveComment} disabled={!commentText.trim() || savingComment}>
                          {#if savingComment}
                            <Loader class="size-4 animate-spin" />
                          {/if}
                          Save
                        </Button>
                      </div>
                    </div>
                  {:else}
                    <!-- View mode -->
                    <div class="flex items-start justify-between">
                      <div class="flex-1 space-y-2">
                        <div class="flex items-center gap-2">
                          <Badge variant={getStateBadgeVariant(comment.state)}>{comment.state}</Badge>
                          <span class="text-muted-foreground text-sm">
                            <LocalTime value={comment.commented_at} format="MMM d, yyyy HH:mm" />
                          </span>
                        </div>
                        <div
                          class="kener-md prose prose-neutral dark:prose-invert prose-code:rounded prose-code:py-[0.2rem] prose-code:font-mono prose-code:text-sm prose-code:font-normal prose-pre:bg-opacity-0 dark:prose-pre:bg-neutral-800 max-w-none"
                        >
                          <SveltePurify html={mdToHTML(comment.comment)} />
                        </div>
                      </div>
                      <div class="ml-4 flex gap-1">
                        <Button variant="ghost" size="icon" onclick={() => startEditComment(comment)}>
                          <PencilIcon class="size-4" />
                        </Button>
                        <Button variant="ghost" size="icon" onclick={() => deleteComment(comment.id)}>
                          <TrashIcon class="size-4" />
                        </Button>
                      </div>
                    </div>
                  {/if}
                </div>
              {/each}
            </div>
          {/if}
        </Card.Content>
      </Card.Root>
    {/if}
  {/if}
</div>

<!-- C4: pick a template, fill its variables, see exactly what would be created.
     Choosing one fills the form above; the Create button is still what writes. -->
<Dialog.Root bind:open={templateDialogOpen} onOpenChange={(o) => !o && (selectedTemplate = null)}>
  <Dialog.Content class="max-h-[85vh] max-w-2xl overflow-y-auto">
    <Dialog.Header>
      <Dialog.Title>{selectedTemplate ? selectedTemplate.name : "Start from a template"}</Dialog.Title>
      <Dialog.Description>
        {#if selectedTemplate}
          Fill in what this template asks for. Nothing is created until you review it and hit Create Incident.
        {:else}
          Most used first, because during an outage the one you want is usually the one you used last time.
        {/if}
      </Dialog.Description>
    </Dialog.Header>

    {#if !selectedTemplate}
      <div class="space-y-2 py-2">
        {#each templates as template (template.id)}
          <button
            type="button"
            class="hover:bg-muted w-full rounded-md border p-3 text-left transition-colors"
            onclick={() => openTemplate(template)}
          >
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-medium">{template.name}</span>
              {#if template.default_severity}
                <Badge variant="outline">{template.default_severity}</Badge>
              {/if}
              <Badge variant="secondary">Used {template.usage_count}×</Badge>
            </div>
            {#if template.description}
              <p class="text-muted-foreground mt-1 text-sm">{template.description}</p>
            {/if}
          </button>
        {/each}
      </div>
    {:else}
      <div class="space-y-4 py-2">
        {#each selectedTemplate.variables as variable (variable.key)}
          <div class="space-y-2">
            <Label for={`tv-${variable.key}`}>
              {variable.label}
              {#if variable.required}<span class="text-destructive">*</span>{/if}
            </Label>
            {#if variable.type === "select"}
              <Select.Root
                type="single"
                value={templateValues[variable.key] ?? ""}
                onValueChange={(v) => {
                  templateValues[variable.key] = v ?? "";
                  void refreshPreview();
                }}
              >
                <Select.Trigger class="w-full">{templateValues[variable.key] || "Choose"}</Select.Trigger>
                <Select.Content>
                  {#each variable.options as option (option)}
                    <Select.Item value={option}>{option}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            {:else if variable.type === "textarea"}
              <Textarea
                id={`tv-${variable.key}`}
                rows={3}
                value={templateValues[variable.key] ?? ""}
                oninput={(e) => {
                  templateValues[variable.key] = (e.currentTarget as HTMLTextAreaElement).value;
                }}
                onblur={() => void refreshPreview()}
              />
            {:else}
              <Input
                id={`tv-${variable.key}`}
                type={variable.type === "number" ? "number" : "text"}
                value={templateValues[variable.key] ?? ""}
                oninput={(e) => {
                  templateValues[variable.key] = (e.currentTarget as HTMLInputElement).value;
                }}
                onblur={() => void refreshPreview()}
              />
            {/if}
          </div>
        {/each}

        {#if preview}
          <div class="space-y-3 rounded-md border p-3">
            <div>
              <p class="text-muted-foreground text-xs tracking-wide uppercase">Title</p>
              <p class="font-medium wrap-break-word">{preview.incident.title}</p>
            </div>
            {#if preview.first_comment}
              <div>
                <p class="text-muted-foreground text-xs tracking-wide uppercase">First update</p>
                <div class="prose prose-sm dark:prose-invert max-w-none">
                  <SveltePurify html={mdToHTML(preview.first_comment)} />
                </div>
              </div>
            {/if}
            {#if preview.components.length > 0}
              <div>
                <p class="text-muted-foreground text-xs tracking-wide uppercase">Components</p>
                <p class="text-sm">
                  {preview.components
                    .map(
                      (c) =>
                        `${availableMonitors.find((m) => m.tag === c.monitor_tag)?.name ?? c.monitor_tag} (${impactLabel(c.component_impact)})`
                    )
                    .join(", ")}
                </p>
              </div>
            {/if}

            {#if preview.missing_required.length > 0}
              <p class="text-destructive flex items-center gap-1 text-sm">
                <AlertTriangleIcon class="size-4" />
                Still needed: {preview.missing_required.join(", ")}
              </p>
            {/if}
            {#if preview.unresolved.length > 0}
              <p class="text-destructive flex items-center gap-1 text-sm">
                <AlertTriangleIcon class="size-4" />
                Nothing fills {preview.unresolved.map((u) => `{{${u}}}`).join(", ")}, so it will render blank.
              </p>
            {/if}
          </div>
        {:else if previewing}
          <div class="flex justify-center py-4"><Spinner /></div>
        {/if}
      </div>
    {/if}

    <Dialog.Footer>
      {#if selectedTemplate}
        <Button variant="outline" onclick={() => (selectedTemplate = null)}>Back</Button>
        <Button onclick={useTemplate} disabled={!preview || preview.missing_required.length > 0}>
          Use this template
        </Button>
      {:else}
        <Button variant="outline" onclick={() => (templateDialogOpen = false)}>Cancel</Button>
      {/if}
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<script lang="ts">
  import { page } from "$app/stores";
  import { goto } from "$app/navigation";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import { Button } from "$lib/components/ui/button/index.js";
  import { Input } from "$lib/components/ui/input/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import { Textarea } from "$lib/components/ui/textarea/index.js";
  import { Spinner } from "$lib/components/ui/spinner/index.js";
  import { Badge } from "$lib/components/ui/badge/index.js";
  import { Checkbox } from "$lib/components/ui/checkbox/index.js";
  import { Switch } from "$lib/components/ui/switch/index.js";
  import * as Card from "$lib/components/ui/card/index.js";
  import * as Select from "$lib/components/ui/select/index.js";
  import * as AlertDialog from "$lib/components/ui/alert-dialog/index.js";
  import * as Breadcrumb from "$lib/components/ui/breadcrumb/index.js";
  import * as Popover from "$lib/components/ui/popover/index.js";
  import * as Command from "$lib/components/ui/command/index.js";
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import TrashIcon from "@lucide/svelte/icons/trash";
  import ChevronsUpDownIcon from "@lucide/svelte/icons/chevrons-up-down";
  import CheckIcon from "@lucide/svelte/icons/check";
  import XIcon from "@lucide/svelte/icons/x";
  import GC from "$lib/global-constants";
  import type {
    TriggerRecord,
    MonitorAlertConfigWithTriggers,
    AlertForType,
    AlertSeverityType,
    YesNoType,
    CreateIncidentMode
  } from "$lib/server/types/db";
  import { t } from "$lib/stores/i18n";
  import { resolve } from "$app/paths";
  import clientResolver from "$lib/client/resolver.js";
  import { getAlertText } from "$lib/alerts/alert-text";

  let { data } = $props();
  const alertConfigId = $derived(data.alert_config_id);
  const isNew = $derived(alertConfigId === "new");
  const canReadTriggers = $derived(data.userPermissions.includes("triggers.read"));

  // State
  let loading = $state(true);
  let saving = $state(false);
  // Without triggers.read, these are the linked triggers, with id and name only
  let triggers = $state<(Pick<TriggerRecord, "id" | "name"> & Partial<TriggerRecord>)[]>([]);
  let monitors = $state<{ tag: string; name: string }[]>([]);
  let sloTargets = $state<{ id: number; name: string }[]>([]);
  let deleteDialogOpen = $state(false);
  let monitorPopoverOpen = $state(false);

  // Form state
  const defaultForm = {
    monitor_tags: [] as string[],
    alert_for: "STATUS" as AlertForType,
    alert_value: "DOWN",
    failure_threshold: 3,
    success_threshold: 1,
    alert_description: "",
    create_incident: "NO" as CreateIncidentMode,
    is_active: "YES" as YesNoType,
    severity: "WARNING" as AlertSeverityType,
    trigger_ids: [] as number[],
    // F1b. Only meaningful when alert_for is SLO_BURN_RATE.
    sla_target_id: null as number | null,
    burn_window_a: "1h",
    burn_threshold_a: 14.4,
    burn_window_b: "6h",
    burn_threshold_b: 6
  };

  let form = $state({ ...defaultForm });

  // Options
  const alertForOptions: { value: AlertForType; label: string }[] = [
    { value: GC.STATUS, label: GC.STATUS },
    { value: GC.LATENCY, label: GC.LATENCY },
    { value: GC.UPTIME, label: GC.UPTIME },
    { value: GC.SLO_BURN_RATE as AlertForType, label: "SLO BURN RATE" },
    { value: GC.CERT_EXPIRY as AlertForType, label: "CERTIFICATE" }
  ];

  /** The windows `sla_evaluations` stores, so the pair below can only name real ones. */
  const burnWindowOptions = [
    { value: "1h", label: "1 hour" },
    { value: "6h", label: "6 hours" },
    { value: "24h", label: "24 hours" },
    { value: "3d", label: "3 days" }
  ];

  /**
   * A burn-rate alert watches an SLO target, so the monitor selector and the
   * alert value are both meaningless for it and the two window rows take their
   * place.
   */
  let isBurnRate = $derived(form.alert_for === GC.SLO_BURN_RATE);

  /**
   * B7. A certificate alert is checked once a day on its own schedule, so the
   * consecutive-check thresholds mean nothing to it: there is no run of samples
   * to count. Hiding them is the honest thing, because leaving them on screen
   * invites an operator to set "3 consecutive failures" and wait three days for
   * a warning they expected immediately.
   */
  let isCertExpiry = $derived(form.alert_for === GC.CERT_EXPIRY);

  const statusValueOptions = [
    { value: GC.DOWN, label: GC.DOWN },
    { value: GC.DEGRADED, label: GC.DEGRADED }
  ];

  const severityOptions: { value: AlertSeverityType; label: string }[] = [
    { value: GC.CRITICAL, label: GC.CRITICAL },
    { value: GC.WARNING, label: GC.WARNING }
  ];

  const yesNoOptions: { value: YesNoType; label: string }[] = [
    { value: GC.YES, label: GC.YES },
    { value: GC.NO, label: GC.NO }
  ];

  // KENER-159. DRAFT opens the incident on the dashboard only, until someone publishes it.
  const createIncidentOptions = $derived<{ value: CreateIncidentMode; label: string }[]>([
    { value: GC.YES, label: GC.YES },
    { value: GC.DRAFT as CreateIncidentMode, label: $t("DRAFT") },
    { value: GC.NO, label: GC.NO }
  ]);

  // Computed labels
  const alertValueLabel = $derived(getAlertText({ kind: "label", alert_for: form.alert_for }));
  const alertValueHelp = $derived(getAlertText({ kind: "help", alert_for: form.alert_for }));
  const alertDescriptionText = $derived(
    getAlertText({
      kind: "description",
      alert_for: form.alert_for,
      alert_value: form.alert_value,
      failure_threshold: Number(form.failure_threshold),
      success_threshold: Number(form.success_threshold)
    })
  );

  // Handlers
  function handleAlertForChange(newValue: AlertForType) {
    form.alert_for = newValue;
    if (newValue === GC.STATUS) {
      form.alert_value = GC.DOWN;
    } else if (newValue === GC.LATENCY) {
      form.alert_value = "1000";
    } else if (newValue === GC.UPTIME) {
      form.alert_value = "99";
    } else if (newValue === GC.CERT_EXPIRY) {
      // Thirty days is the first of the standard 30/14/7 ladder, and the one an
      // operator creating a single certificate alert almost always wants.
      form.alert_value = "30";
      // One reading is the whole evidence: there is no flapping to smooth out,
      // and a threshold above 1 would silently delay every warning by that many
      // days.
      form.failure_threshold = 1;
      form.success_threshold = 1;
      // B7 is explicit that a certificate warning must not mark the monitor
      // down. It still cannot, because the impact is OPERATIONAL either way,
      // but defaulting this to NO means the common case never creates an
      // incident for something that is not an outage.
      form.create_incident = GC.NO as CreateIncidentMode;
    } else if (newValue === GC.SLO_BURN_RATE) {
      // The classic fast-burn rule, so the standard rule is what somebody gets
      // without having to know the numbers.
      form.alert_value = "";
      form.burn_window_a = "1h";
      form.burn_threshold_a = 14.4;
      form.burn_window_b = "6h";
      form.burn_threshold_b = 6;
    }
  }

  function toggleMonitor(monitorTag: string) {
    if (form.monitor_tags.includes(monitorTag)) {
      form.monitor_tags = form.monitor_tags.filter((tag) => tag !== monitorTag);
    } else {
      form.monitor_tags = [...form.monitor_tags, monitorTag];
    }
  }

  function toggleTrigger(triggerId: number) {
    if (form.trigger_ids.includes(triggerId)) {
      form.trigger_ids = form.trigger_ids.filter((id) => id !== triggerId);
    } else {
      form.trigger_ids = [...form.trigger_ids, triggerId];
    }
  }

  // API calls
  async function loadTriggers() {
    if (!canReadTriggers) return;

    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "getTriggers",
          data: { status: GC.ACTIVE }
        })
      });
      triggers = await response.json();
    } catch (error) {
      console.error("Failed to load triggers", error);
    }
  }

  async function loadMonitors() {
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "getMonitors",
          data: {}
        })
      });
      const result = await response.json();
      if (!result.error && Array.isArray(result)) {
        monitors = result.map((m: { tag: string; name: string }) => ({ tag: m.tag, name: m.name }));
      }
    } catch (error) {
      console.error("Failed to load monitors", error);
    }
  }

  async function loadSloTargets() {
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "getSlaTargets", data: {} })
      });
      const result = await response.json();
      if (!result.error && Array.isArray(result.targets)) {
        sloTargets = result.targets.map((t: { id: number; name: string }) => ({ id: t.id, name: t.name }));
      }
    } catch (error) {
      console.error("Failed to load SLO targets", error);
    }
  }

  async function loadAlertConfig() {
    if (isNew) return;

    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "getMonitorAlertConfigById",
          data: { id: parseInt(alertConfigId) }
        })
      });
      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
        goto(clientResolver(resolve, "/manage/app/alerts"));
      } else {
        const config = result as MonitorAlertConfigWithTriggers;
        form = {
          monitor_tags: config.monitor_tags || [],
          alert_for: config.alert_for,
          alert_value: config.alert_value,
          failure_threshold: config.failure_threshold,
          success_threshold: config.success_threshold,
          alert_description: config.alert_description || "",
          create_incident: config.create_incident,
          is_active: config.is_active,
          severity: config.severity,
          trigger_ids: config.triggers.map((t) => t.id),
          sla_target_id: config.sla_target_id ?? null,
          burn_window_a: config.burn_window_a ?? "1h",
          burn_threshold_a: config.burn_threshold_a ?? 14.4,
          burn_window_b: config.burn_window_b ?? "6h",
          burn_threshold_b: config.burn_threshold_b ?? 6
        };
        if (!canReadTriggers) triggers = config.triggers;
      }
    } catch (error) {
      console.error("Failed to load alert config", error);
      toast.error("Failed to load alert configuration");
      goto(clientResolver(resolve, "/manage/app/alerts"));
    }
  }

  async function saveAlertConfig() {
    // A burn-rate alert has no monitors; it names an SLO target instead.
    if (isBurnRate) {
      if (!form.sla_target_id) {
        toast.error("Please choose an SLO target");
        return;
      }
    } else if (form.monitor_tags.length === 0) {
      toast.error("Please select at least one monitor");
      return;
    }

    saving = true;
    try {
      const action = isNew ? "createMonitorAlertConfig" : "updateMonitorAlertConfig";
      const data: Record<string, unknown> = {
        monitor_tags: form.monitor_tags,
        alert_for: form.alert_for,
        alert_value: form.alert_value,
        failure_threshold: form.failure_threshold,
        success_threshold: form.success_threshold,
        alert_description: form.alert_description || null,
        create_incident: form.create_incident,
        severity: form.severity,
        trigger_ids: form.trigger_ids
      };

      if (isBurnRate) {
        data.sla_target_id = form.sla_target_id;
        data.burn_window_a = form.burn_window_a;
        data.burn_threshold_a = Number(form.burn_threshold_a);
        data.burn_window_b = form.burn_window_b;
        data.burn_threshold_b = Number(form.burn_threshold_b);
      }

      if (!isNew) {
        data.id = parseInt(alertConfigId);
        data.is_active = form.is_active;
      }

      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, data })
      });

      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
      } else {
        toast.success(isNew ? "Alert created successfully" : "Alert updated successfully");
        if (isNew) {
          goto(clientResolver(resolve, `/manage/app/alerts/${result.id}`));
        }
      }
    } catch (error) {
      toast.error("Failed to save alert");
    } finally {
      saving = false;
    }
  }

  async function deleteAlertConfig() {
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "deleteMonitorAlertConfig",
          data: { id: parseInt(alertConfigId) }
        })
      });

      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
      } else {
        toast.success("Alert deleted successfully");
        goto(clientResolver(resolve, "/manage/app/alerts"));
      }
    } catch (error) {
      toast.error("Failed to delete alert");
    } finally {
      deleteDialogOpen = false;
    }
  }

  onMount(async () => {
    loading = true;
    await Promise.all([loadTriggers(), loadMonitors(), loadSloTargets(), loadAlertConfig()]);
    loading = false;
  });
</script>

<div class="container mx-auto space-y-6 py-6">
  <!-- Breadcrumb -->
  <Breadcrumb.Root>
    <Breadcrumb.List>
      <Breadcrumb.Item>
        <Breadcrumb.Link href={clientResolver(resolve, "/manage/app/alerts")}>Alerts</Breadcrumb.Link>
      </Breadcrumb.Item>
      <Breadcrumb.Separator />
      <Breadcrumb.Item>
        <Breadcrumb.Page>{isNew ? "New Alert" : `Edit Alert #${alertConfigId}`}</Breadcrumb.Page>
      </Breadcrumb.Item>
    </Breadcrumb.List>
  </Breadcrumb.Root>

  {#if loading}
    <div class="flex flex-col items-center gap-4 py-16">
      <Spinner class="size-8" />
      <p class="text-muted-foreground">Loading...</p>
    </div>
  {:else}
    <Card.Root>
      <Card.Content class="space-y-6 pt-6">
        <!-- Monitor Selection (Searchable Multi-select). Hidden for a burn-rate
             alert, which watches an SLO target instead of monitors. -->
        <div class="flex flex-col gap-2" class:hidden={isBurnRate}>
          <Label>Monitors</Label>
          <p class="text-muted-foreground text-xs">Select which monitors this alert applies to</p>
          <Popover.Root bind:open={monitorPopoverOpen}>
            <Popover.Trigger>
              <Button variant="outline" role="combobox" class="w-full justify-between font-normal">
                {#if form.monitor_tags.length === 0}
                  Select monitors...
                {:else if form.monitor_tags.length === 1}
                  {monitors.find((m) => m.tag === form.monitor_tags[0])?.name || form.monitor_tags[0]}
                {:else}
                  {form.monitor_tags.length} monitors selected
                {/if}
                <ChevronsUpDownIcon class="text-muted-foreground size-4 shrink-0" />
              </Button>
            </Popover.Trigger>
            <Popover.Content class="w-[var(--bits-popover-trigger-width)] p-0" align="start">
              <Command.Root>
                <Command.Input placeholder="Search monitors..." />
                <Command.List>
                  <Command.Empty>No monitors found.</Command.Empty>
                  <Command.Group>
                    {#each monitors as monitor (monitor.tag)}
                      <Command.Item value={monitor.name} onSelect={() => toggleMonitor(monitor.tag)}>
                        <CheckIcon
                          class="size-4 {form.monitor_tags.includes(monitor.tag) ? 'opacity-100' : 'opacity-0'}"
                        />
                        {monitor.name}
                      </Command.Item>
                    {/each}
                  </Command.Group>
                </Command.List>
              </Command.Root>
            </Popover.Content>
          </Popover.Root>
          {#if form.monitor_tags.length > 0}
            <div class="flex flex-wrap gap-1.5">
              {#each form.monitor_tags as tag (tag)}
                <Badge variant="secondary" class="gap-1 pr-1">
                  {monitors.find((m) => m.tag === tag)?.name || tag}
                  <button type="button" class="hover:bg-muted rounded-sm p-0.5" onclick={() => toggleMonitor(tag)}>
                    <XIcon class="size-3" />
                  </button>
                </Badge>
              {/each}
            </div>
          {/if}
        </div>

        <!-- Alert For -->
        <div class="flex flex-col gap-2">
          <Label for="alert-for">Alert Type</Label>
          <Select.Root
            type="single"
            value={form.alert_for}
            onValueChange={(v) => v && handleAlertForChange(v as AlertForType)}
          >
            <Select.Trigger id="alert-for" class="w-full">
              {alertForOptions.find((o) => o.value === form.alert_for)?.label || "Select type"}
            </Select.Trigger>
            <Select.Content>
              {#each alertForOptions as option}
                <Select.Item value={option.value}>{option.label}</Select.Item>
              {/each}
            </Select.Content>
          </Select.Root>
        </div>

        <!-- SLO target and the burn rule (F1b) -->
        {#if isBurnRate}
          <div class="flex flex-col gap-2">
            <Label for="slo-target">SLO target</Label>
            <p class="text-muted-foreground text-xs">
              Which objective's error budget this alert watches. Burn rates come from the target's own evaluation,
              recomputed every five minutes.
            </p>
            {#if sloTargets.length === 0}
              <p class="text-muted-foreground text-sm">No SLO targets yet. Create one under SLOs first.</p>
            {:else}
              <Select.Root
                type="single"
                value={form.sla_target_id ? String(form.sla_target_id) : ""}
                onValueChange={(v) => (form.sla_target_id = v ? Number(v) : null)}
              >
                <Select.Trigger id="slo-target" class="w-full">
                  {sloTargets.find((t) => t.id === form.sla_target_id)?.name || "Select a target"}
                </Select.Trigger>
                <Select.Content>
                  {#each sloTargets as target (target.id)}
                    <Select.Item value={String(target.id)}>{target.name}</Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            {/if}
          </div>

          <div class="flex flex-col gap-2">
            <Label>Burn rate rule</Label>
            <p class="text-muted-foreground text-xs">
              Fires only when <b>both</b> windows are at or above their thresholds, which is what stops one bad five minutes
              paging somebody. The defaults are the classic fast-burn rule: 14.4x over an hour spends a 30-day budget in about
              two days.
            </p>
            <div class="grid gap-3 sm:grid-cols-2">
              {#each [{ w: "a", label: "First window" }, { w: "b", label: "Second window" }] as pair (pair.w)}
                <div class="flex flex-col gap-2 rounded-md border p-3">
                  <Label class="text-xs">{pair.label}</Label>
                  <Select.Root
                    type="single"
                    value={pair.w === "a" ? form.burn_window_a : form.burn_window_b}
                    onValueChange={(v) => {
                      if (!v) return;
                      if (pair.w === "a") form.burn_window_a = v;
                      else form.burn_window_b = v;
                    }}
                  >
                    <Select.Trigger class="w-full">
                      {burnWindowOptions.find(
                        (o) => o.value === (pair.w === "a" ? form.burn_window_a : form.burn_window_b)
                      )?.label || "Window"}
                    </Select.Trigger>
                    <Select.Content>
                      {#each burnWindowOptions as option (option.value)}
                        <Select.Item value={option.value}>{option.label}</Select.Item>
                      {/each}
                    </Select.Content>
                  </Select.Root>
                  {#if pair.w === "a"}
                    <Input type="number" step="0.1" min="0" bind:value={form.burn_threshold_a} />
                  {:else}
                    <Input type="number" step="0.1" min="0" bind:value={form.burn_threshold_b} />
                  {/if}
                  <p class="text-muted-foreground text-xs">Threshold, as a multiple of the sustainable rate.</p>
                </div>
              {/each}
            </div>
          </div>
        {/if}

        <!-- Alert Value. A burn-rate alert has no single threshold value; its
             rule is the two windows above. -->
        <div class="flex flex-col gap-2" class:hidden={isBurnRate}>
          <Label for="alert-value">{alertValueLabel}</Label>
          {#if form.alert_for === "STATUS"}
            <Select.Root type="single" value={form.alert_value} onValueChange={(v) => v && (form.alert_value = v)}>
              <Select.Trigger id="alert-value" class="w-full">
                {form.alert_value}
              </Select.Trigger>
              <Select.Content>
                {#each statusValueOptions as option}
                  <Select.Item value={option.value}>{option.label}</Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
          {:else}
            <Input
              id="alert-value"
              type="number"
              min={form.alert_for === GC.UPTIME || isCertExpiry ? "0" : "1"}
              max={form.alert_for === GC.UPTIME ? "100" : isCertExpiry ? "365" : undefined}
              bind:value={form.alert_value}
            />
          {/if}
          <p class="text-muted-foreground text-xs">{alertValueHelp}</p>
        </div>

<<<<<<< HEAD
        <!--
          Thresholds. Hidden for a certificate alert, which is checked once a day
          on its own schedule and has no run of consecutive samples to count.
          Leaving them visible would invite "3 consecutive failures" and a
          warning that arrives three days late.
        -->
        {#if !isCertExpiry}
          <div class="grid grid-cols-2 gap-4">
            <div class="flex flex-col gap-2">
              <Label for="failure-threshold">Failure Threshold</Label>
              <Input id="failure-threshold" type="number" min="1" bind:value={form.failure_threshold} />
              <p class="text-muted-foreground text-xs">Consecutive failures before alert</p>
            </div>

            <div class="flex flex-col gap-2">
              <Label for="success-threshold">Success Threshold</Label>
              <Input id="success-threshold" type="number" min="1" bind:value={form.success_threshold} />
              <p class="text-muted-foreground text-xs">Consecutive successes to resolve</p>
            </div>
=======
        <!-- Thresholds -->
        <div class="grid grid-cols-2 gap-4">
          <div class="flex flex-col gap-2">
            <Label for="failure-threshold">Failure Threshold</Label>
            <Input id="failure-threshold" type="number" min="1" bind:value={form.failure_threshold} />
            <p class="text-muted-foreground text-xs">
              {form.alert_for === GC.UPTIME
                ? "Number of latest checks whose uptime triggers the alert"
                : "Consecutive failures before alert"}
            </p>
          </div>

          <div class="flex flex-col gap-2">
            <Label for="success-threshold">Success Threshold</Label>
            <Input id="success-threshold" type="number" min="1" bind:value={form.success_threshold} />
            <p class="text-muted-foreground text-xs">
              {form.alert_for === GC.UPTIME
                ? "Number of latest checks whose uptime must also be back to resolve"
                : "Consecutive successes to resolve"}
            </p>
>>>>>>> 2abd6209dc4f44e491448a8219db3c56a77d8642
          </div>
        {/if}

        <!-- Generated Alert Text -->
        <div class="flex flex-col gap-2">
          <Label>Details</Label>
          <p class="text-muted-foreground bg-muted/40 rounded-md border p-3 text-sm">{alertDescriptionText}</p>
        </div>

        <!-- Severity -->
        <div class="flex flex-col gap-2">
          <Label for="severity">Severity</Label>
          <Select.Root
            type="single"
            value={form.severity}
            onValueChange={(v) => v && (form.severity = v as AlertSeverityType)}
          >
            <Select.Trigger id="severity" class="w-full">
              {severityOptions.find((o) => o.value === form.severity)?.label || "Select severity"}
            </Select.Trigger>
            <Select.Content>
              {#each severityOptions as option}
                <Select.Item value={option.value}>{option.label}</Select.Item>
              {/each}
            </Select.Content>
          </Select.Root>
        </div>

        <!-- Create Incident -->
        <div class="flex flex-col gap-2">
          <Label for="create-incident">Create Incident</Label>
          <Select.Root
            type="single"
            value={form.create_incident}
            onValueChange={(v) => v && (form.create_incident = v as CreateIncidentMode)}
          >
            <Select.Trigger id="create-incident" class="w-full">
              {createIncidentOptions.find((o) => o.value === form.create_incident)?.label ?? form.create_incident}
            </Select.Trigger>
            <Select.Content>
              {#each createIncidentOptions as option}
                <Select.Item value={option.value}>{option.label}</Select.Item>
              {/each}
            </Select.Content>
          </Select.Root>
          <p class="text-muted-foreground text-xs">Automatically create an incident when this alert triggers</p>
        </div>

        <!-- Is Active (only when editing) -->
        {#if !isNew}
          <div class="flex items-center justify-between">
            <div>
              <Label>Active</Label>
              <p class="text-muted-foreground text-xs">Enable or disable this alert</p>
            </div>
            <Switch
              checked={form.is_active === GC.YES}
              onCheckedChange={(checked) => (form.is_active = checked ? GC.YES : GC.NO)}
            />
          </div>
        {/if}

        <!-- Description -->
        <div class="flex flex-col gap-2">
          <Label for="alert-description">Description (optional)</Label>
          <Textarea
            id="alert-description"
            placeholder="Add a description for this alert..."
            bind:value={form.alert_description}
            rows={2}
          />
        </div>

        <!-- Triggers -->
        {#if triggers.length > 0}
          <div class="flex flex-col gap-2">
            <Label>Notification Triggers</Label>
            <p class="text-muted-foreground text-xs">Select which triggers to notify when this alert fires</p>
            <div class="mt-2 grid gap-2">
              {#each triggers as trigger (trigger.id)}
                <label
                  class="bg-muted/30 hover:bg-muted/50 flex cursor-pointer items-center gap-3 rounded-md border p-3"
                >
                  <Checkbox
                    checked={form.trigger_ids.includes(trigger.id)}
                    onCheckedChange={() => toggleTrigger(trigger.id)}
                  />
                  <div class="flex-1">
                    <p class="text-sm font-medium">{trigger.name}</p>
                    {#if trigger.trigger_desc}
                      <p class="text-muted-foreground text-xs">{trigger.trigger_desc}</p>
                    {/if}
                  </div>
                  {#if trigger.trigger_type}
                    <Badge variant="outline" class="text-xs capitalize">{trigger.trigger_type}</Badge>
                  {/if}
                </label>
              {/each}
            </div>
          </div>
        {:else if !canReadTriggers}
          <p class="text-muted-foreground text-sm">You do not have permission to view notification triggers.</p>
        {:else}
          <p class="text-muted-foreground text-sm">
            No notification triggers available. <a
              href={clientResolver(resolve, "/manage/app/triggers")}
              class="text-primary underline">Create a trigger</a
            > to receive notifications.
          </p>
        {/if}
      </Card.Content>

      <Card.Footer class="flex justify-between">
        <Button variant="outline" onclick={() => goto(clientResolver(resolve, "/manage/app/alerts"))}>Cancel</Button>
        <Button onclick={saveAlertConfig} disabled={saving}>
          {#if saving}
            <Spinner class="size-4" />
          {/if}
          {isNew ? "Create Alert" : "Save Changes"}
        </Button>
      </Card.Footer>
    </Card.Root>

    <!-- Danger Zone (only when editing) -->
    {#if !isNew}
      <Card.Root class="border-destructive">
        <Card.Header>
          <Card.Title class="text-destructive">Danger Zone</Card.Title>
          <Card.Description>Irreversible actions for this alert configuration.</Card.Description>
        </Card.Header>
        <Card.Content>
          <Button variant="destructive" onclick={() => (deleteDialogOpen = true)}>
            <TrashIcon class="size-4" />
            Delete Alert
          </Button>
        </Card.Content>
      </Card.Root>
    {/if}
  {/if}
</div>

<!-- Delete Confirmation Dialog -->
<AlertDialog.Root bind:open={deleteDialogOpen}>
  <AlertDialog.Content>
    <AlertDialog.Header>
      <AlertDialog.Title>Delete Alert</AlertDialog.Title>
      <AlertDialog.Description>
        Are you sure you want to delete this alert? This action cannot be undone.
      </AlertDialog.Description>
    </AlertDialog.Header>
    <AlertDialog.Footer>
      <AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
      <AlertDialog.Action onclick={deleteAlertConfig}>Delete</AlertDialog.Action>
    </AlertDialog.Footer>
  </AlertDialog.Content>
</AlertDialog.Root>

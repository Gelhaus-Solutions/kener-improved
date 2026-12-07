<script lang="ts">
  import { Button } from "$lib/components/ui/button/index.js";
  import { Input } from "$lib/components/ui/input/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import { Badge } from "$lib/components/ui/badge/index.js";
  import { Spinner } from "$lib/components/ui/spinner/index.js";
  import * as Card from "$lib/components/ui/card/index.js";
  import * as Dialog from "$lib/components/ui/dialog/index.js";
  import CheckIcon from "@lucide/svelte/icons/check";
  import XIcon from "@lucide/svelte/icons/x";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import { toast } from "svelte-sonner";
  import { isFleetAgent, testFailureHint, workerState, type FleetTest, type ViewAgent } from "$lib/probes/fleetView";

  // KENER-227. The one Worker this organisation's fleet regions run from:
  // saved, tested and removed in place, above the regions it serves.

  interface Props {
    fleet: { configured: boolean; url: string | null; secret_hint: string | null };
    agents: ViewAgent[];
    call: (action: string, data: Record<string, unknown>) => Promise<any>;
    /** Reloads the screen without unmounting this card. */
    onChanged: () => Promise<void>;
    onAddRegion: () => void;
  }

  let { fleet, agents, call, onChanged, onAddRegion }: Props = $props();

  let editing = $state(false);
  let replacingKey = $state(false);
  let url = $state("");
  let secret = $state("");
  let urlError = $state<string | null>(null);
  let keyError = $state<string | null>(null);
  let saving = $state(false);
  let testing = $state(false);
  let test = $state<FleetTest | null>(null);
  let confirmingRemove = $state(false);

  const showForm = $derived(!fleet.configured || editing);
  /** A first save always takes a key; an edit only when the stored one is being replaced. */
  const takesKey = $derived(!fleet.configured || replacingKey);
  const regionCount = $derived(agents.filter(isFleetAgent).length);
  const worker = $derived(workerState(agents, test));
  const busy = $derived(saving || testing);

  function clearForm() {
    secret = "";
    replacingKey = false;
    urlError = null;
    keyError = null;
  }

  function openEdit() {
    clearForm();
    url = fleet.url ?? "";
    editing = true;
  }

  function cancelEdit() {
    clearForm();
    editing = false;
  }

  async function runTest() {
    testing = true;
    test = null;
    try {
      test = await call("testProbeFleet", {});
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not test the Worker");
    } finally {
      testing = false;
    }
  }

  /** The Worker is tested from what was saved, so a save is always followed by a test of it. */
  async function save(event: SubmitEvent) {
    event.preventDefault();
    urlError = null;
    keyError = null;
    // The action keeps the stored key when none is sent, which an opened and empty
    // "new key" field must not mean.
    if (replacingKey && !secret.trim()) {
      keyError = "The shared key is required";
      return;
    }

    saving = true;
    try {
      await call("setProbeFleet", { url: url.trim(), ...(takesKey ? { secret: secret.trim() } : {}) });
    } catch (e) {
      const message = e instanceof Error ? e.message : "Could not save the Worker";
      if (/shared key/i.test(message)) keyError = message;
      else urlError = message;
      saving = false;
      return;
    }
    clearForm();
    test = null;
    await onChanged();
    editing = false;
    saving = false;
    await runTest();
  }

  async function remove() {
    saving = true;
    try {
      await call("deleteProbeFleet", {});
      confirmingRemove = false;
      test = null;
      url = "";
      clearForm();
      await onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not remove the Worker");
    } finally {
      saving = false;
    }
  }

  function sentence(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
  }
</script>

<Card.Root class={worker === "not_answering" && !showForm ? "border-destructive/55" : ""}>
  <Card.Content class="flex flex-col gap-3">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="flex flex-wrap items-center gap-2 font-semibold">
        Cloudflare fleet
        {#if !showForm && worker === "answering"}
          <Badge variant="outline" class="border-green-600/45 text-green-700 dark:text-green-400">
            <CheckIcon />
            Answering
          </Badge>
        {:else if !showForm && worker === "not_answering"}
          <Badge variant="destructive"><XIcon />Not answering</Badge>
        {/if}
      </h2>
      {#if !showForm}
        <div class="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={busy} onclick={runTest}>
            {#if testing}<Spinner />{/if}
            Test connection
          </Button>
          <Button variant="outline" size="sm" disabled={busy} onclick={openEdit}>Edit</Button>
          <Button variant="outline" size="sm" disabled={busy} onclick={() => (confirmingRemove = true)}>Remove</Button>
          <Button size="sm" disabled={busy} onclick={onAddRegion}>
            <PlusIcon class="size-4" />
            Add fleet region
          </Button>
        </div>
      {/if}
    </div>

    {#if showForm}
      <form class="flex flex-col gap-3" onsubmit={save} novalidate>
        <div class="grid gap-3 sm:grid-cols-[3fr_2fr]">
          <div class="flex flex-col gap-2">
            <Label for="fleet-url">Worker URL</Label>
            <Input
              id="fleet-url"
              type="url"
              bind:value={url}
              placeholder="https://kener-probe-fleet.example.workers.dev"
              aria-invalid={!!urlError}
              aria-describedby={urlError ? "fleet-url-error" : undefined}
            />
            {#if urlError}
              <p id="fleet-url-error" role="alert" class="text-destructive text-xs">{urlError}</p>
            {/if}
          </div>
          <div class="flex flex-col gap-2">
            {#if takesKey}
              <Label for="fleet-key">{fleet.configured ? "New shared key" : "Shared key"}</Label>
              <div class="flex items-center gap-2">
                <Input
                  id="fleet-key"
                  type="password"
                  autocomplete="new-password"
                  bind:value={secret}
                  placeholder="Paste the key"
                  aria-invalid={!!keyError}
                  aria-describedby={keyError ? "fleet-key-error" : fleet.configured ? undefined : "fleet-key-help"}
                />
                {#if fleet.configured}
                  <Button variant="ghost" size="sm" disabled={busy} onclick={clearForm}>
                    Keep &hellip;{fleet.secret_hint}
                  </Button>
                {/if}
              </div>
              {#if keyError}
                <p id="fleet-key-error" role="alert" class="text-destructive text-xs">{keyError}</p>
              {:else if !fleet.configured}
                <p id="fleet-key-help" class="text-muted-foreground text-xs">
                  The value of KENER_FLEET_SECRET on the Worker, at least 16 characters.
                </p>
              {/if}
            {:else}
              <p class="text-sm leading-none font-medium">Shared key</p>
              <div
                class="bg-background flex h-9 items-center justify-between gap-2 rounded-md border pr-1 pl-3 text-sm"
              >
                <span>&hellip;{fleet.secret_hint}</span>
                <Button variant="ghost" size="sm" class="h-7" disabled={busy} onclick={() => (replacingKey = true)}>
                  Replace key
                </Button>
              </div>
            {/if}
          </div>
        </div>
        <div class="flex flex-wrap justify-end gap-2">
          {#if fleet.configured}
            <Button variant="outline" disabled={busy} onclick={cancelEdit}>Cancel</Button>
          {/if}
          <Button type="submit" disabled={busy}>
            {#if saving}<Spinner />{/if}
            Save and test
          </Button>
        </div>
      </form>
    {:else}
      <p class="text-muted-foreground flex flex-wrap gap-x-3 text-sm">
        <span class="font-mono text-xs leading-5 break-all">{fleet.url}</span>
        <span>key &hellip;{fleet.secret_hint}</span>
        <span>{regionCount} fleet region{regionCount === 1 ? "" : "s"}</span>
      </p>
    {/if}

    <!-- In the document before there is a result, so one arriving is announced. -->
    <div role="status" class={test && !showForm ? "" : "sr-only"}>
      {#if test && !showForm}
        <div
          class="flex items-start gap-2 rounded-md border px-3 py-2 text-sm {test.ok
            ? 'border-green-600/50'
            : 'border-destructive/60'}"
        >
          {#if test.ok}
            <CheckIcon class="mt-0.5 size-4 shrink-0 text-green-700 dark:text-green-400" />
            <span>Worker answered in {test.latency_ms} ms</span>
          {:else}
            <XIcon class="text-destructive mt-0.5 size-4 shrink-0" />
            <div class="min-w-0">
              <p class="font-medium break-words">{sentence(test.error ?? "The Worker could not be called")}</p>
              {#if testFailureHint(test.error ?? "")}
                <p class="text-muted-foreground text-xs">{testFailureHint(test.error ?? "")}</p>
              {/if}
            </div>
          {/if}
        </div>
      {/if}
    </div>

    <div class="border-t pt-3 text-sm">
      <p class="font-medium">HTTP (API) monitors only.</p>
      <p class="text-muted-foreground text-xs">
        Checked locally instead: custom eval, self-signed certificate, proxy, HTTP/2, pinned TLS version, client
        certificate, body on GET or HEAD.
      </p>
      <p class="text-muted-foreground text-xs">
        A monitor with a $SECRET needs &ldquo;Allow secrets over plaintext&rdquo;.
      </p>
    </div>
  </Card.Content>
</Card.Root>

<Dialog.Root bind:open={confirmingRemove}>
  <Dialog.Content>
    <Dialog.Header>
      <Dialog.Title>Remove the fleet Worker?</Dialog.Title>
      <Dialog.Description>
        The URL and key are deleted.
        {#if regionCount === 1}
          1 fleet region stays without a Worker, and its monitors are checked locally from the next tick unless another
          agent covers the region.
        {:else if regionCount > 1}
          {regionCount} fleet regions stay without a Worker, and their monitors are checked locally from the next tick unless
          another agent covers the region.
        {/if}
      </Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="outline" disabled={busy} onclick={() => (confirmingRemove = false)}>Cancel</Button>
      <Button variant="destructive" disabled={busy} onclick={remove}>Remove Worker</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

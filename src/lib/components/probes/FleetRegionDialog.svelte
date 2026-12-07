<script lang="ts">
  import { Button } from "$lib/components/ui/button/index.js";
  import { Input } from "$lib/components/ui/input/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import * as Dialog from "$lib/components/ui/dialog/index.js";
  import * as RadioGroup from "$lib/components/ui/radio-group/index.js";
  import * as Select from "$lib/components/ui/select/index.js";
  import { toast } from "svelte-sonner";
  import { locationName, locationNote } from "$lib/probes/fleetView";

  // KENER-227. Adds one location of the saved Worker to a region. No token
  // follows: the Worker's key is the only credential the fleet has.

  interface Props {
    hints: readonly string[];
    addedHints: string[];
    regions: Array<{ id: number; label: string }>;
    call: (action: string, data: Record<string, unknown>) => Promise<any>;
    onCreated: () => Promise<void>;
  }

  let { hints, addedHints, regions, call, onCreated }: Props = $props();

  const NEW_REGION = "__new__";

  let open = $state(false);
  let busy = $state(false);
  let hint = $state("");
  let region = $state(NEW_REGION);
  let regionName = $state("");
  let regionCode = $state("");
  let name = $state("");
  let weight = $state("1");

  const canCreate = $derived(
    hint.length > 0 &&
      name.trim().length > 0 &&
      (region !== NEW_REGION || (regionName.trim().length > 0 && regionCode.trim().length > 0))
  );

  function defaultName(forHint: string): string {
    return `Fleet ${locationName(forHint)}`;
  }

  /** A name nobody has typed over follows the location. */
  function pickHint(next: string) {
    if (!name.trim() || name === defaultName(hint)) name = defaultName(next);
    hint = next;
  }

  export function show() {
    hint = hints.find((h) => !addedHints.includes(h)) ?? hints[0] ?? "";
    name = defaultName(hint);
    // A new region, not the first existing one: that is the merged verdict, where
    // an agent replaces the local check.
    region = NEW_REGION;
    regionName = "";
    regionCode = "";
    weight = "1";
    open = true;
  }

  async function create() {
    busy = true;
    try {
      await call("createProbeAgent", {
        name: name.trim(),
        weight: Number(weight),
        fleet_hint: hint,
        ...(region === NEW_REGION
          ? { new_region: { code: regionCode.trim(), name: regionName.trim() } }
          : { region_id: Number(region) })
      });
      toast.success(`${name.trim()} added`);
      open = false;
      await onCreated();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not add that fleet region");
    } finally {
      busy = false;
    }
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="max-h-[85vh] overflow-y-auto">
    <Dialog.Header>
      <Dialog.Title>New fleet region</Dialog.Title>
    </Dialog.Header>
    <div class="flex flex-col gap-4">
      <div class="flex flex-col gap-2">
        <p id="fleet-location-label" class="text-sm leading-none font-medium">Location</p>
        <RadioGroup.Root
          value={hint}
          onValueChange={pickHint}
          class="grid grid-cols-2 gap-2 sm:grid-cols-3"
          aria-labelledby="fleet-location-label"
          aria-describedby="fleet-location-help"
        >
          {#each hints as option (option)}
            <Label
              for={`fleet-hint-${option}`}
              class="has-[[data-state=checked]]:border-primary has-[[data-state=checked]]:bg-muted has-[[data-state=checked]]:ring-primary has-[:focus-visible]:ring-ring/50 flex cursor-pointer flex-col items-start justify-start gap-0.5 rounded-md border px-2.5 py-2 leading-snug has-[:focus-visible]:ring-[3px] has-[[data-state=checked]]:ring-1"
            >
              <RadioGroup.Item value={option} id={`fleet-hint-${option}`} class="sr-only" />
              <span>{locationName(option)}</span>
              <span class="text-muted-foreground text-xs font-normal">
                {[option, addedHints.includes(option) ? "added" : null, locationNote(option)]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </Label>
          {/each}
        </RadioGroup.Root>
        <p id="fleet-location-help" class="text-muted-foreground text-xs">
          Cloudflare places it near this location, without a guarantee.
        </p>
      </div>

      <div class="flex flex-col gap-2">
        <Label for="fleet-region">Region</Label>
        <Select.Root type="single" value={region} onValueChange={(v) => (region = v || NEW_REGION)}>
          <Select.Trigger id="fleet-region" class="w-full">
            {region === NEW_REGION ? "A new region" : regions.find((r) => r.id === Number(region))?.label}
          </Select.Trigger>
          <Select.Content>
            {#each regions as option (option.id)}
              <Select.Item value={String(option.id)}>{option.label}</Select.Item>
            {/each}
            <Select.Item value={NEW_REGION}>A new region&hellip;</Select.Item>
          </Select.Content>
        </Select.Root>
      </div>

      {#if region === NEW_REGION}
        <div class="grid gap-3 sm:grid-cols-[3fr_2fr]">
          <div class="flex flex-col gap-2">
            <Label for="fleet-region-name">Region name</Label>
            <Input id="fleet-region-name" bind:value={regionName} placeholder="Singapore" />
          </div>
          <div class="flex flex-col gap-2">
            <Label for="fleet-region-code">Region code</Label>
            <Input id="fleet-region-code" bind:value={regionCode} placeholder="ap-southeast" />
          </div>
        </div>
      {/if}

      <div class="grid gap-3 sm:grid-cols-[3fr_2fr]">
        <div class="flex flex-col gap-2">
          <Label for="fleet-name">Name</Label>
          <Input id="fleet-name" bind:value={name} />
        </div>
        <div class="flex flex-col gap-2">
          <Label for="fleet-weight">Weight</Label>
          <Input id="fleet-weight" type="number" min="0" step="1" bind:value={weight} />
          <p class="text-muted-foreground text-xs">
            Its say among the agents of this region. 0 records the result without a vote.
          </p>
        </div>
      </div>
    </div>
    <Dialog.Footer>
      <Button variant="outline" disabled={busy} onclick={() => (open = false)}>Cancel</Button>
      <Button disabled={busy || !canCreate} onclick={create}>Add fleet region</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

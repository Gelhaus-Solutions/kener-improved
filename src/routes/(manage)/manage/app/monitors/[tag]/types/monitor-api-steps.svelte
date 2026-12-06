<script lang="ts">
  import { Input } from "$lib/components/ui/input/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import { Textarea } from "$lib/components/ui/textarea/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import * as Select from "$lib/components/ui/select/index.js";
  import Plus from "@lucide/svelte/icons/plus";
  import X from "@lucide/svelte/icons/x";
  import ArrowUp from "@lucide/svelte/icons/arrow-up";
  import ArrowDown from "@lucide/svelte/icons/arrow-down";
  import { MAX_STEPS, STEP_METHODS, type ApiStep, type ExtractSource } from "$lib/apiSteps";

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let { data = $bindable() }: { data: any } = $props();

  const sources: Array<{ value: ExtractSource; label: string; hint: string }> = [
    { value: "json", label: "JSON body", hint: "access_token or data.items[0].id" },
    { value: "header", label: "Header", hint: "Set-Cookie" },
    { value: "regex", label: "Pattern", hint: '"token":"(\\w+)"' },
    { value: "status", label: "Status code", hint: "" }
  ];
  const sourceLabel = (value: string) => sources.find((s) => s.value === value)?.label ?? value;
  const hintFor = (value: string) => sources.find((s) => s.value === value)?.hint ?? "";

  const steps = $derived<ApiStep[]>(Array.isArray(data.steps) ? data.steps : []);

  function commit(next: ApiStep[]) {
    if (next.length === 0) delete data.steps;
    else data.steps = next;
  }

  function addStep() {
    commit([...steps, { name: `step${steps.length + 1}`, method: "GET", url: "", extract: [] }]);
  }

  function removeStep(index: number) {
    commit(steps.filter((_, i) => i !== index));
  }

  function move(index: number, by: -1 | 1) {
    const next = [...steps];
    const target = index + by;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    commit(next);
  }

  function addHeader(step: ApiStep) {
    step.headers = [...(step.headers ?? []), { key: "", value: "" }];
  }

  function removeHeader(step: ApiStep, index: number) {
    step.headers = (step.headers ?? []).filter((_, i) => i !== index);
  }

  function addExtraction(step: ApiStep) {
    step.extract = [...(step.extract ?? []), { variable: "", from: "json", path: "" }];
  }

  function removeExtraction(step: ApiStep, index: number) {
    step.extract = (step.extract ?? []).filter((_, i) => i !== index);
  }
</script>

<div class="space-y-3">
  <div class="flex items-center justify-between">
    <div>
      <Label>Steps</Label>
      <p class="text-muted-foreground text-xs">
        Requests that run first, in order. A step can extract values that later steps and this request use as
        <code>{"{{name}}"}</code>. A step that fails ends the check.
      </p>
    </div>
    <Button variant="outline" size="sm" onclick={addStep} disabled={steps.length >= MAX_STEPS}>
      <Plus class="mr-1 size-4" />
      Add Step
    </Button>
  </div>

  {#each steps as step, index (index)}
    <div class="space-y-3 rounded-lg border p-3">
      <div class="flex items-center gap-2">
        <span class="text-muted-foreground w-14 shrink-0 text-xs font-medium">Step {index + 1}</span>
        <Input bind:value={step.name} placeholder="Name" class="flex-1" aria-label="Step name" />
        <Button variant="ghost" size="icon" onclick={() => move(index, -1)} disabled={index === 0} aria-label="Move up">
          <ArrowUp class="size-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          onclick={() => move(index, 1)}
          disabled={index === steps.length - 1}
          aria-label="Move down"
        >
          <ArrowDown class="size-4" />
        </Button>
        <Button variant="ghost" size="icon" onclick={() => removeStep(index)} aria-label="Remove step">
          <X class="size-4" />
        </Button>
      </div>

      <div class="grid grid-cols-4 gap-2">
        <div class="col-span-3">
          <Input bind:value={step.url} placeholder="https://auth.example.com/token" aria-label="Step URL" />
        </div>
        <Select.Root type="single" value={step.method} onValueChange={(v) => v && (step.method = v)}>
          <Select.Trigger class="w-full" aria-label="Step method">{step.method}</Select.Trigger>
          <Select.Content>
            {#each STEP_METHODS as method (method)}
              <Select.Item value={method}>{method}</Select.Item>
            {/each}
          </Select.Content>
        </Select.Root>
      </div>

      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <Label class="text-xs">Headers</Label>
          <Button variant="ghost" size="sm" onclick={() => addHeader(step)}>
            <Plus class="mr-1 size-3" />
            Add Header
          </Button>
        </div>
        {#each step.headers ?? [] as header, headerIndex (headerIndex)}
          <div class="flex items-center gap-2">
            <Input bind:value={header.key} placeholder="Header Key" class="flex-1" />
            <Input bind:value={header.value} placeholder="Header Value" class="flex-1" />
            <Button
              variant="ghost"
              size="icon"
              onclick={() => removeHeader(step, headerIndex)}
              aria-label="Remove header"
            >
              <X class="size-4" />
            </Button>
          </div>
        {/each}
      </div>

      {#if step.method !== "GET" && step.method !== "HEAD"}
        <Textarea bind:value={step.body} placeholder={'{"user": "probe"}'} rows={3} aria-label="Step body" />
      {/if}

      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <Label class="text-xs">Extract</Label>
          <Button variant="ghost" size="sm" onclick={() => addExtraction(step)}>
            <Plus class="mr-1 size-3" />
            Add Value
          </Button>
        </div>
        {#each step.extract ?? [] as extraction, extractionIndex (extractionIndex)}
          <div class="flex items-center gap-2">
            <Input bind:value={extraction.variable} placeholder="variable" class="w-32" aria-label="Variable name" />
            <Select.Root
              type="single"
              value={extraction.from}
              onValueChange={(v) => v && (extraction.from = v as ExtractSource)}
            >
              <Select.Trigger class="w-36" aria-label="Source">{sourceLabel(extraction.from)}</Select.Trigger>
              <Select.Content>
                {#each sources as source (source.value)}
                  <Select.Item value={source.value}>{source.label}</Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
            {#if extraction.from !== "status"}
              <Input
                bind:value={extraction.path}
                placeholder={hintFor(extraction.from)}
                class="flex-1"
                aria-label="Path"
              />
            {:else}
              <div class="flex-1"></div>
            {/if}
            <Button
              variant="ghost"
              size="icon"
              onclick={() => removeExtraction(step, extractionIndex)}
              aria-label="Remove value"
            >
              <X class="size-4" />
            </Button>
          </div>
        {/each}
      </div>
    </div>
  {/each}
</div>

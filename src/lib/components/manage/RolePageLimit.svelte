<script lang="ts">
  import * as Checkbox from "$lib/components/ui/checkbox/index.js";
  import * as RadioGroup from "$lib/components/ui/radio-group/index.js";
  import { Label } from "$lib/components/ui/label/index.js";

  interface PageOption {
    id: number;
    page_path: string;
    page_title: string;
  }

  interface Props {
    pages: PageOption[];
    restricted: boolean;
    selected: number[];
    /** Built-in role: always every page. */
    builtIn?: boolean;
    disabled?: boolean;
    /** The role holds `api_keys.write`, whose keys no page limit reaches. */
    createsApiKeys?: boolean;
  }

  let {
    pages,
    restricted = $bindable(),
    selected = $bindable(),
    builtIn = false,
    disabled = false,
    createsApiKeys = false
  }: Props = $props();

  function toggle(id: number, checked: boolean) {
    selected = checked ? [...selected, id] : selected.filter((other) => other !== id);
  }

  const choiceClass =
    "has-data-[state=checked]:border-primary has-data-[state=checked]:bg-muted flex items-center gap-3 rounded-lg border p-3";
</script>

<section class="flex flex-col gap-2">
  <h3 id="role-pages-heading" class="text-sm font-semibold">Status pages</h3>
  {#if builtIn}
    <p class="text-sm">All pages</p>
  {:else}
    <RadioGroup.Root
      class="gap-2"
      aria-labelledby="role-pages-heading"
      {disabled}
      bind:value={() => (restricted ? "only" : "all"), (value) => (restricted = value === "only")}
    >
      <Label class={choiceClass}>
        <RadioGroup.Item value="all" />
        All pages
      </Label>
      <Label class={choiceClass}>
        <RadioGroup.Item value="only" />
        Only these pages
      </Label>
    </RadioGroup.Root>

    {#if restricted}
      <div
        role="group"
        aria-label="Pages"
        aria-describedby={selected.length === 0 ? "role-pages-empty" : undefined}
        class="divide-y rounded-xl border"
      >
        {#each pages as page (page.id)}
          <Label class="flex min-h-10 items-center gap-3 px-3 py-2">
            <Checkbox.Root
              checked={selected.includes(page.id)}
              onCheckedChange={(checked) => toggle(page.id, checked)}
              {disabled}
            />
            <span class="min-w-0 truncate">{page.page_title}</span>
            <span class="text-muted-foreground ml-auto font-mono text-xs">/{page.page_path}</span>
          </Label>
        {/each}
      </div>
      {#if selected.length === 0}
        <p id="role-pages-empty" class="text-destructive text-sm">
          {disabled ? "None left" : "Pick at least one page."}
        </p>
      {/if}
      {#if createsApiKeys}
        <p class="text-destructive text-sm">API keys this role creates are not limited to pages.</p>
      {/if}
    {/if}
  {/if}
</section>

<script lang="ts">
  import { resolve } from "$app/paths";
  import clientResolver from "$lib/client/resolver.js";
  import * as Card from "$lib/components/ui/card/index.js";
  import * as RadioGroup from "$lib/components/ui/radio-group/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import { Input } from "$lib/components/ui/input/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import { Textarea } from "$lib/components/ui/textarea/index.js";
  import { toast } from "svelte-sonner";
  import Loader from "@lucide/svelte/icons/loader";
  import SaveIcon from "@lucide/svelte/icons/save";

  // KENER-63. Who may open this page (option B1). The password is write-only:
  // the server says whether one is set, never what it is.
  type Visibility = "PUBLIC" | "PASSWORD" | "VIEWERS";
  interface AccessView {
    id: number;
    visibility: Visibility;
    has_password: boolean;
    password_expires_at: number | null;
    cidrs: string;
  }

  let { pageId, isNew }: { pageId: number; isNew: boolean } = $props();

  let visibility = $state<Visibility>("PUBLIC");
  let hasPassword = $state(false);
  let password = $state("");
  let expiresLocal = $state("");
  let cidrs = $state("");
  let saving = $state(false);
  let loaded = $state(false);

  const choices: { value: Visibility; title: string; hint: string }[] = [
    { value: "PUBLIC", title: "Public", hint: "Anyone" },
    { value: "PASSWORD", title: "Password", hint: "One shared password" },
    { value: "VIEWERS", title: "Viewers", hint: "People you add, by emailed code" }
  ];

  /** UTC seconds to the `datetime-local` value, in the browser's zone. */
  function toLocalInput(seconds: number | null): string {
    if (seconds === null) return "";
    const d = new Date(seconds * 1000);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function apply(view: AccessView) {
    visibility = view.visibility;
    hasPassword = view.has_password;
    expiresLocal = toLocalInput(view.password_expires_at);
    cidrs = view.cidrs;
    password = "";
  }

  async function call(action: string, data: Record<string, unknown>): Promise<AccessView> {
    const response = await fetch(clientResolver(resolve, "/manage/api"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, data })
    });
    const result = await response.json();
    if (result?.error) throw new Error(result.error);
    return result;
  }

  async function load() {
    try {
      apply(await call("getPageAccess", { id: pageId }));
      loaded = true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not load access");
    }
  }

  async function save() {
    saving = true;
    try {
      const expires = expiresLocal ? Math.floor(new Date(expiresLocal).getTime() / 1000) : null;
      apply(
        await call("setPageAccess", {
          id: pageId,
          visibility,
          password: visibility === "PASSWORD" ? password : null,
          password_expires_at: visibility === "PASSWORD" ? expires : null,
          cidrs: visibility === "PUBLIC" ? "" : cidrs
        })
      );
      toast.success("Access saved");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save access");
    } finally {
      saving = false;
    }
  }

  $effect(() => {
    if (!isNew && Number.isFinite(pageId)) void load();
  });
</script>

<Card.Root>
  <Card.Header>
    <Card.Title>Access</Card.Title>
  </Card.Header>
  <Card.Content class="space-y-4">
    {#if isNew}
      <p class="text-muted-foreground text-sm">Save the page first, then set its access.</p>
    {:else}
      <RadioGroup.Root bind:value={visibility} class="grid gap-2 sm:grid-cols-3" aria-label="Who may open this page">
        {#each choices as choice (choice.value)}
          <Label
            for="access-{choice.value}"
            class="has-[[data-state=checked]]:border-primary flex cursor-pointer items-start gap-3 rounded-md border p-3 font-normal"
          >
            <RadioGroup.Item value={choice.value} id="access-{choice.value}" class="mt-0.5" />
            <span class="flex flex-col gap-0.5">
              <span class="font-medium">{choice.title}</span>
              <span class="text-muted-foreground text-xs">{choice.hint}</span>
            </span>
          </Label>
        {/each}
      </RadioGroup.Root>

      {#if visibility === "PASSWORD"}
        <div class="grid gap-4 sm:grid-cols-2">
          <div class="flex flex-col gap-2">
            <Label for="access-password">{hasPassword ? "New password" : "Password"}</Label>
            <Input
              id="access-password"
              type="password"
              autocomplete="new-password"
              bind:value={password}
              placeholder={hasPassword ? "Set, leave empty to keep" : "At least 8 characters"}
            />
          </div>
          <div class="flex flex-col gap-2">
            <Label for="access-expires">Expires</Label>
            <Input id="access-expires" type="datetime-local" bind:value={expiresLocal} />
          </div>
        </div>
      {/if}

      {#if visibility !== "PUBLIC"}
        <div class="flex flex-col gap-2">
          <Label for="access-cidrs">Open without signing in from</Label>
          <Textarea
            id="access-cidrs"
            bind:value={cidrs}
            rows={3}
            class="font-mono text-sm"
            placeholder={"10.0.0.0/8\n2001:db8::/32"}
          />
        </div>
      {/if}

      {#if visibility === "VIEWERS"}
        <Button variant="link" class="h-auto px-0" href={clientResolver(resolve, "/manage/app/pages/viewers")}>
          Manage viewers
        </Button>
      {/if}

      <div class="flex justify-end">
        <Button onclick={save} disabled={saving || !loaded}>
          {#if saving}
            <Loader class="h-4 w-4 animate-spin" />
          {:else}
            <SaveIcon class="h-4 w-4" />
          {/if}
          Save access
        </Button>
      </div>
    {/if}
  </Card.Content>
</Card.Root>

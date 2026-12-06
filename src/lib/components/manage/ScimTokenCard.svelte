<script lang="ts">
  import { Button } from "$lib/components/ui/button/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import { Spinner } from "$lib/components/ui/spinner/index.js";
  import * as Card from "$lib/components/ui/card/index.js";
  import * as AlertDialog from "$lib/components/ui/alert-dialog/index.js";
  import Copy from "@lucide/svelte/icons/copy";
  import Check from "@lucide/svelte/icons/check";
  import KeyRound from "@lucide/svelte/icons/key-round";
  import { toast } from "svelte-sonner";
  import { onMount } from "svelte";
  import { resolve } from "$app/paths";
  import clientResolver from "$lib/client/resolver.js";

  // KENER-166. The org's SCIM token: created, replaced or revoked here, shown once.

  interface ScimToken {
    token_hint: string;
    created_at: number;
    last_used_at: number | null;
  }

  let token = $state<ScimToken | null>(null);
  let secret = $state("");
  let loading = $state(true);
  let working = $state(false);
  let confirm = $state<"rotate" | "revoke" | null>(null);
  let copied = $state<"url" | "secret" | null>(null);

  const baseUrl = $derived(
    typeof window === "undefined" ? "" : `${window.location.origin}${resolve("/").replace(/\/$/, "")}/api/scim/v2`
  );

  async function callApi(action: string): Promise<Record<string, unknown>> {
    const response = await fetch(clientResolver(resolve, "/manage/api"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, data: {} })
    });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || body.error)
      throw new Error(String(body.error ?? `Request failed with status ${response.status}`));
    return body;
  }

  async function load() {
    loading = true;
    try {
      token = ((await callApi("getScimToken")).token as ScimToken | null) ?? null;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not load the SCIM token");
    } finally {
      loading = false;
    }
  }

  async function create() {
    working = true;
    try {
      const result = await callApi("createScimToken");
      secret = String(result.secret ?? "");
      token = (result.token as ScimToken | null) ?? null;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not create the SCIM token");
    } finally {
      working = false;
      confirm = null;
    }
  }

  async function revoke() {
    working = true;
    try {
      await callApi("revokeScimToken");
      token = null;
      secret = "";
      toast.success("SCIM token revoked");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not revoke the SCIM token");
    } finally {
      working = false;
      confirm = null;
    }
  }

  function copy(value: string, which: "url" | "secret") {
    navigator.clipboard.writeText(value);
    copied = which;
    setTimeout(() => (copied = null), 2000);
  }

  function date(seconds: number): string {
    return new Date(seconds * 1000).toLocaleString();
  }

  onMount(load);
</script>

<Card.Root>
  <Card.Header>
    <Card.Title>SCIM provisioning</Card.Title>
    <Card.Description>
      Your identity provider creates, updates and deactivates this organisation's users. Set the OIDC issuer above
      first: provisioned users sign in through it.
    </Card.Description>
  </Card.Header>
  <Card.Content class="flex flex-col gap-4">
    <div class="grid gap-2">
      <Label>SCIM base URL</Label>
      <div class="relative">
        <code class="bg-muted block rounded-md border px-3 py-2 pr-12 font-mono text-sm">{baseUrl}</code>
        <Button
          size="icon"
          variant="ghost"
          class="absolute top-1/2 right-2 h-7 w-7 -translate-y-1/2"
          aria-label="Copy SCIM base URL"
          onclick={() => copy(baseUrl, "url")}
        >
          {#if copied === "url"}<Check class="h-4 w-4 text-green-500" />{:else}<Copy class="h-4 w-4" />{/if}
        </Button>
      </div>
    </div>

    {#if secret}
      <div class="rounded-md border border-green-600 bg-green-50 p-3 dark:bg-green-950/20">
        <Label>Token</Label>
        <div class="relative mt-2">
          <code class="bg-background block rounded-md border px-3 py-2 pr-12 font-mono text-sm break-all">{secret}</code
          >
          <Button
            size="icon"
            variant="ghost"
            class="absolute top-1/2 right-2 h-7 w-7 -translate-y-1/2"
            aria-label="Copy SCIM token"
            onclick={() => copy(secret, "secret")}
          >
            {#if copied === "secret"}<Check class="h-4 w-4 text-green-500" />{:else}<Copy class="h-4 w-4" />{/if}
          </Button>
        </div>
        <p class="text-muted-foreground mt-2 text-xs">It is not shown again.</p>
      </div>
    {/if}

    {#if loading}
      <Spinner class="h-5 w-5" />
    {:else if token}
      <div class="flex flex-wrap items-center justify-between gap-3">
        <p class="text-muted-foreground text-sm">
          Token ending in <code>{token.token_hint}</code>, created {date(token.created_at)}, last used
          {token.last_used_at ? date(token.last_used_at) : "never"}.
        </p>
        <div class="flex gap-2">
          <Button variant="outline" size="sm" disabled={working} onclick={() => (confirm = "rotate")}>Rotate</Button>
          <Button variant="destructive" size="sm" disabled={working} onclick={() => (confirm = "revoke")}>
            Revoke
          </Button>
        </div>
      </div>
    {:else}
      <div>
        <Button disabled={working} onclick={create}>
          {#if working}<Spinner class="mr-2 h-4 w-4" />{:else}<KeyRound class="mr-2 h-4 w-4" />{/if}
          Create token
        </Button>
      </div>
    {/if}
  </Card.Content>
</Card.Root>

<AlertDialog.Root
  open={confirm !== null}
  onOpenChange={(open) => {
    if (!open) confirm = null;
  }}
>
  <AlertDialog.Content>
    <AlertDialog.Header>
      <AlertDialog.Title>{confirm === "rotate" ? "Rotate the SCIM token?" : "Revoke the SCIM token?"}</AlertDialog.Title
      >
      <AlertDialog.Description>
        {confirm === "rotate"
          ? "The current token stops working now. Provisioning resumes once the new one is in your identity provider."
          : "The token stops working now and provisioning stops until you create a new one."}
      </AlertDialog.Description>
    </AlertDialog.Header>
    <AlertDialog.Footer>
      <AlertDialog.Cancel disabled={working}>Cancel</AlertDialog.Cancel>
      <AlertDialog.Action disabled={working} onclick={confirm === "rotate" ? create : revoke}>
        {#if working}<Spinner class="mr-2 h-4 w-4" />{/if}
        {confirm === "rotate" ? "Rotate" : "Revoke"}
      </AlertDialog.Action>
    </AlertDialog.Footer>
  </AlertDialog.Content>
</AlertDialog.Root>

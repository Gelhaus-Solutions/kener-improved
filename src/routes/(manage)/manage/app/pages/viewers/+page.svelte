<script lang="ts">
  import { onMount } from "svelte";
  import { resolve } from "$app/paths";
  import clientResolver from "$lib/client/resolver.js";
  import { canReachRoute, routeIdForManageUrl } from "$lib/routePermissions.js";
  import SectionTabs from "../../../section-tabs.svelte";
  import { PAGES_TABS } from "../tabs.js";
  import * as Table from "$lib/components/ui/table/index.js";
  import * as Sheet from "$lib/components/ui/sheet/index.js";
  import * as Item from "$lib/components/ui/item/index.js";
  import { Badge } from "$lib/components/ui/badge/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import { Checkbox } from "$lib/components/ui/checkbox/index.js";
  import { Input } from "$lib/components/ui/input/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import { Spinner } from "$lib/components/ui/spinner/index.js";
  import { toast } from "svelte-sonner";
  import { formatDistanceToNow } from "date-fns";
  import Plus from "@lucide/svelte/icons/plus";
  import TrashIcon from "@lucide/svelte/icons/trash";

  // KENER-63. The people who may read private pages (option B1). One row per
  // person, whatever number of pages they read.
  interface Viewer {
    id: number;
    email: string;
    name: string | null;
    status: string;
    last_seen_at: number | null;
    page_ids: number[];
  }
  interface PageOption {
    id: number;
    page_title: string;
    page_path: string;
  }

  let { data } = $props();
  const tabs = PAGES_TABS.filter((tab) => canReachRoute(data.userPermissions, routeIdForManageUrl(tab.url)));
  const canWrite = $derived((data.userPermissions ?? []).includes("pages.write"));

  let viewers = $state<Viewer[]>([]);
  let pages = $state<PageOption[]>([]);
  let loading = $state(true);
  let loadError = $state<string | null>(null);

  let sheetOpen = $state(false);
  let editing = $state<Viewer | null>(null);
  let form = $state({ email: "", name: "", pageIds: [] as number[], disabled: false });
  let saving = $state(false);

  const pageTitle = $derived(new Map(pages.map((p) => [p.id, p.page_title])));

  async function call<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
    const response = await fetch(clientResolver(resolve, "/manage/api"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, data: payload })
    });
    const result = await response.json();
    if (result?.error) throw new Error(result.error);
    return result as T;
  }

  async function load() {
    loading = true;
    loadError = null;
    try {
      const [v, p] = await Promise.all([call<Viewer[]>("getPageViewers"), call<PageOption[]>("getPages")]);
      viewers = v;
      pages = p;
    } catch (e) {
      loadError = e instanceof Error ? e.message : "Could not load viewers";
    } finally {
      loading = false;
    }
  }

  function openSheet(viewer: Viewer | null) {
    editing = viewer;
    form = {
      email: viewer?.email ?? "",
      name: viewer?.name ?? "",
      pageIds: [...(viewer?.page_ids ?? [])],
      disabled: viewer?.status === "DISABLED"
    };
    sheetOpen = true;
  }

  function togglePage(id: number, on: boolean) {
    form.pageIds = on ? [...form.pageIds, id] : form.pageIds.filter((p) => p !== id);
  }

  async function save() {
    saving = true;
    try {
      await call("savePageViewer", {
        id: editing?.id ?? null,
        email: form.email,
        name: form.name,
        status: form.disabled ? "DISABLED" : "ACTIVE",
        page_ids: form.pageIds
      });
      sheetOpen = false;
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save the viewer");
    } finally {
      saving = false;
    }
  }

  async function remove() {
    if (!editing) return;
    saving = true;
    try {
      await call("deletePageViewer", { id: editing.id });
      sheetOpen = false;
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not remove the viewer");
    } finally {
      saving = false;
    }
  }

  function lastSeen(seconds: number | null): string {
    return seconds ? formatDistanceToNow(new Date(seconds * 1000), { addSuffix: true }) : "Never";
  }

  onMount(() => {
    void load();
  });
</script>

<SectionTabs {tabs} />
<div class="flex w-full flex-col gap-4 p-4">
  {#if canWrite}
    <div class="mb-4 flex justify-end">
      <Button class="cursor-pointer" onclick={() => openSheet(null)}>
        <Plus class="size-4" />
        Add viewer
      </Button>
    </div>
  {/if}

  {#if loading}
    <Item.Root variant="muted" class="mx-auto">
      <Item.Media><Spinner /></Item.Media>
      <Item.Content><Item.Title>Loading viewers</Item.Title></Item.Content>
    </Item.Root>
  {:else if loadError}
    <div class="text-destructive py-8 text-center">{loadError}</div>
  {:else if viewers.length === 0}
    <div class="text-muted-foreground py-8 text-center">No viewers yet.</div>
  {:else}
    <div class="ktable rounded-xl border">
      <Table.Root>
        <Table.Header>
          <Table.Row>
            <Table.Head>Email</Table.Head>
            <Table.Head>Name</Table.Head>
            <Table.Head>Pages</Table.Head>
            <Table.Head>Last seen</Table.Head>
            <Table.Head>Status</Table.Head>
            <Table.Head class="text-right"></Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {#each viewers as viewer (viewer.id)}
            <Table.Row>
              <Table.Cell class="font-medium">{viewer.email}</Table.Cell>
              <Table.Cell>{viewer.name ?? ""}</Table.Cell>
              <Table.Cell>
                <div class="flex flex-wrap gap-1">
                  {#each viewer.page_ids.slice(0, 2) as id (id)}
                    <Badge variant="secondary">{pageTitle.get(id) ?? `#${id}`}</Badge>
                  {/each}
                  {#if viewer.page_ids.length > 2}
                    <Badge variant="outline">+{viewer.page_ids.length - 2}</Badge>
                  {/if}
                </div>
              </Table.Cell>
              <Table.Cell class="text-muted-foreground">{lastSeen(viewer.last_seen_at)}</Table.Cell>
              <Table.Cell class={viewer.status === "DISABLED" ? "text-muted-foreground" : ""}>
                {viewer.status === "DISABLED" ? "Disabled" : "Active"}
              </Table.Cell>
              <Table.Cell class="text-right">
                {#if canWrite}
                  <Button variant="ghost" size="sm" onclick={() => openSheet(viewer)}>Edit</Button>
                {/if}
              </Table.Cell>
            </Table.Row>
          {/each}
        </Table.Body>
      </Table.Root>
    </div>
  {/if}
</div>

<Sheet.Root bind:open={sheetOpen}>
  <Sheet.Content side="right" class="w-full overflow-y-auto sm:max-w-lg">
    <Sheet.Header>
      <Sheet.Title>{editing ? "Edit viewer" : "Add viewer"}</Sheet.Title>
    </Sheet.Header>
    <form
      class="flex flex-col gap-4 p-4"
      onsubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div class="flex flex-col gap-2">
        <Label for="viewer-email">Email</Label>
        <Input
          id="viewer-email"
          type="email"
          autocomplete="off"
          bind:value={form.email}
          placeholder="name@company.com"
          required
        />
      </div>
      <div class="flex flex-col gap-2">
        <Label for="viewer-name">Name</Label>
        <Input id="viewer-name" bind:value={form.name} placeholder="Optional" />
      </div>
      <fieldset class="flex flex-col gap-2">
        <legend class="mb-2 text-sm font-medium">Pages</legend>
        <div class="divide-y rounded-md border">
          {#each pages as p (p.id)}
            <Label for="viewer-page-{p.id}" class="flex cursor-pointer items-center gap-3 p-3 font-normal">
              <Checkbox
                id="viewer-page-{p.id}"
                checked={form.pageIds.includes(p.id)}
                onCheckedChange={(on) => togglePage(p.id, on === true)}
              />
              <span>{p.page_title}</span>
              <span class="text-muted-foreground ml-auto font-mono text-xs">/{p.page_path}</span>
            </Label>
          {/each}
        </div>
      </fieldset>
      <Label for="viewer-disabled" class="flex cursor-pointer items-center gap-3 font-normal">
        <Checkbox id="viewer-disabled" bind:checked={form.disabled} />
        Disabled
      </Label>
      <div class="flex items-center gap-2 pt-2">
        {#if editing}
          <Button type="button" variant="ghost" class="text-destructive" disabled={saving} onclick={remove}>
            <TrashIcon class="size-4" />
            Remove
          </Button>
        {/if}
        <div class="ml-auto flex gap-2">
          <Button type="button" variant="outline" onclick={() => (sheetOpen = false)}>Cancel</Button>
          <Button type="submit" disabled={saving}>
            {#if saving}<Spinner />{/if}
            {editing ? "Save" : "Add"}
          </Button>
        </div>
      </div>
    </form>
  </Sheet.Content>
</Sheet.Root>

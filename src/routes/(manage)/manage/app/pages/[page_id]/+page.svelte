<script lang="ts">
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import * as Card from "$lib/components/ui/card/index.js";
  import * as Breadcrumb from "$lib/components/ui/breadcrumb/index.js";
  import * as Select from "$lib/components/ui/select/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import { Input } from "$lib/components/ui/input/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import { Spinner } from "$lib/components/ui/spinner/index.js";
  import { Switch } from "$lib/components/ui/switch/index.js";
  import { Textarea } from "$lib/components/ui/textarea/index.js";
  import { Checkbox } from "$lib/components/ui/checkbox/index.js";
  import { toast } from "svelte-sonner";
  import Loader from "@lucide/svelte/icons/loader";
  import SaveIcon from "@lucide/svelte/icons/save";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import XIcon from "@lucide/svelte/icons/x";
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
  import UploadIcon from "@lucide/svelte/icons/upload";
  import ImageIcon from "@lucide/svelte/icons/image";
  import TrashIcon from "@lucide/svelte/icons/trash";
  import type { PageRecord, MonitorRecord, PageSettingsType } from "$lib/server/types/db.js";
  import { mode } from "mode-watcher";
  import CodeMirror from "svelte-codemirror-editor";
  import { onMount } from "svelte";
  import { markdown } from "@codemirror/lang-markdown";
  import { githubLight, githubDark } from "@uiw/codemirror-theme-github";
  import { resolve } from "$app/paths";
  import clientResolver from "$lib/client/resolver.js";
  import GC from "$lib/global-constants.js";
  import { ResolveMonitorLatencyDisplay } from "$lib/clientTools.js";

  // Default page settings
  const defaultPageSettings: PageSettingsType = {
    monitor_status_history_days: {
      desktop: GC.DEFAULT_STATUS_HISTORY_DAYS_DESKTOP,
      mobile: GC.DEFAULT_STATUS_HISTORY_DAYS_MOBILE
    },
    monitor_layout_style: GC.DEFAULT_MONITOR_LAYOUT_STYLE,
<<<<<<< HEAD
    // G1/G2. Both off, matching the server's defaults in dashboardController:
    // a page saved from this screen must not start behaving differently from one
    // that has never been opened here.
    status_filter: { enabled: false },
    group_display: { mode: "none", collapsed_by_default: false, show_group_summary: true },
    // G3, an opt-out: a page is listed in the switcher unless it says otherwise.
    switcher: { listed: true }
=======
    monitor_latency_display: ResolveMonitorLatencyDisplay(undefined)
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
  };

  interface PageWithMonitors extends PageRecord {
    monitors?: { monitor_tag: string }[];
  }

  // Get page ID from URL params
  const pageId = $derived(page.params.page_id);
  const isNew = $derived(pageId === "new");

  // State
  let loading = $state(true);
  let saving = $state(false);
  let savingMonitors = $state(false);
  let uploadingLogo = $state(false);
  let uploadingSocialPreview = $state(false);

  // Page data
  let currentPage = $state<PageWithMonitors | null>(null);
  let monitors = $state<MonitorRecord[]>([]);

  // Form state
  let formData = $state({
    page_path: "",
    page_title: "",
    page_header: "",
    page_subheader: "",
    page_logo: ""
  });

  // G4: custom domains
  interface PageDomain {
    id: number;
    page_id: number;
    hostname: string;
    status: string;
    is_primary: string;
    verified_at: number | null;
  }

  let domains = $state<PageDomain[]>([]);
  let newDomainHost = $state("");
  let savingDomain = $state(false);

  async function callAction(action: string, data: Record<string, unknown>) {
    const response = await fetch(clientResolver(resolve, "/manage/api"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, data })
    });
    const result = await response.json();
    if (result?.error) throw new Error(result.error);
    return result;
  }

  async function loadDomains() {
    if (isNew) return;
    try {
      domains = await callAction("getPageDomains", { page_id: Number(pageId) });
    } catch {
      // A page that simply has no domains is the common case; a failure here
      // must not block the rest of the screen from rendering.
      domains = [];
    }
  }

  async function addDomain() {
    const hostname = newDomainHost.trim();
    if (!hostname) return;
    savingDomain = true;
    try {
      await callAction("savePageDomain", { page_id: Number(pageId), hostname });
      newDomainHost = "";
      await loadDomains();
      toast.success("Domain added. Point its DNS at this instance, then mark it active.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to add domain");
    } finally {
      savingDomain = false;
    }
  }

  async function setDomainStatus(domain: PageDomain, status: string) {
    try {
      await callAction("savePageDomain", { id: domain.id, status });
      await loadDomains();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to update domain");
    }
  }

  async function makePrimary(domain: PageDomain) {
    try {
      await callAction("setPrimaryPageDomain", { id: domain.id });
      await loadDomains();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to set primary domain");
    }
  }

  async function removeDomain(domain: PageDomain) {
    try {
      await callAction("deletePageDomain", { id: domain.id });
      await loadDomains();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to remove domain");
    }
  }

  // Monitor selection
  let selectedMonitorTag = $state("");
  let selectedMonitors = $state<string[]>([]);
  let addingMonitor = $state(false);
  let removingMonitor = $state<string | null>(null);
  let reordering = $state(false);

  // Delete state
  let deleteConfirmText = $state("");
  let deleting = $state(false);
  const canDelete = $derived(
    !isNew &&
      currentPage &&
      currentPage.page_path !== "" &&
      deleteConfirmText === `delete ${currentPage?.page_path || "home"}`
  );

  // Page settings state
  let pageSettings = $state<PageSettingsType>(structuredClone(defaultPageSettings));
  const isHistoryDesktopValid = $derived(
    Number.isInteger(pageSettings.monitor_status_history_days.desktop) &&
      pageSettings.monitor_status_history_days.desktop >= GC.STATUS_HISTORY_DAYS_MIN &&
      pageSettings.monitor_status_history_days.desktop <= GC.STATUS_HISTORY_DAYS_MAX
  );
  const isHistoryMobileValid = $derived(
    Number.isInteger(pageSettings.monitor_status_history_days.mobile) &&
      pageSettings.monitor_status_history_days.mobile >= GC.STATUS_HISTORY_DAYS_MIN &&
      pageSettings.monitor_status_history_days.mobile <= GC.STATUS_HISTORY_DAYS_MAX
  );
  let savingDisplaySettings = $state(false);
  let savingSeoSettings = $state(false);

  // Validation
  const isFormValid = $derived(formData.page_title.trim().length > 0 && formData.page_header.trim().length > 0);

  async function fetchPage() {
    if (isNew) {
      loading = false;
      return;
    }

    loading = true;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "getPages" })
      });
      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
        goto(clientResolver(resolve, "/manage/app/pages"));
        return;
      }

      const foundPage = result.find((p: PageWithMonitors) => p.id === parseInt(pageId || "0"));
      if (foundPage) {
        currentPage = foundPage;
        formData = {
          page_path: foundPage.page_path,
          page_title: foundPage.page_title,
          page_header: foundPage.page_header,
          page_subheader: foundPage.page_subheader || "",
          page_logo: foundPage.page_logo || ""
        };
        selectedMonitors = foundPage.monitors?.map((m: { monitor_tag: string }) => m.monitor_tag) || [];
        // Load page settings with defaults
        if (foundPage.page_settings_json) {
          try {
            const parsed =
              typeof foundPage.page_settings_json === "string"
                ? JSON.parse(foundPage.page_settings_json)
                : foundPage.page_settings_json;
<<<<<<< HEAD
            const defaults = structuredClone(defaultPageSettings);
            // One level down for the nested blocks: a plain spread would replace
            // `group_display` wholesale, so a page saved before a field existed
            // would load with that field undefined rather than defaulted, and
            // this screen would bind a switch to `undefined`.
            pageSettings = {
              ...defaults,
              ...parsed,
              monitor_status_history_days: {
                ...defaults.monitor_status_history_days,
                ...(parsed?.monitor_status_history_days ?? {})
              },
              status_filter: { ...defaults.status_filter, ...(parsed?.status_filter ?? {}) },
              group_display: { ...defaults.group_display, ...(parsed?.group_display ?? {}) },
              switcher: { ...defaults.switcher, ...(parsed?.switcher ?? {}) }
            };
=======
            pageSettings = { ...structuredClone(defaultPageSettings), ...parsed };
            pageSettings.monitor_latency_display = ResolveMonitorLatencyDisplay(parsed?.monitor_latency_display);
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
          } catch {
            pageSettings = structuredClone(defaultPageSettings);
          }
        } else {
          pageSettings = structuredClone(defaultPageSettings);
        }
      } else {
        toast.error("Page not found");
        goto(clientResolver(resolve, "/manage/app/pages"));
      }
    } catch (e) {
      toast.error("Failed to load page");
      goto(clientResolver(resolve, "/manage/app/pages"));
    } finally {
      loading = false;
    }
  }

  async function fetchMonitors() {
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "getMonitors", data: {} })
      });
      const result = await response.json();
      if (!result.error) {
        monitors = result;
      }
    } catch (e) {
      console.error("Failed to fetch monitors", e);
    }
  }

  async function savePage() {
    if (!isFormValid) return;

    saving = true;
    try {
      const action = isNew ? "createPage" : "updatePage";
      // Make page_path URL-friendly: lowercase, replace spaces with hyphens, remove special chars
      const sanitizedPath = formData.page_path
        .toLowerCase()
        .trim()
        .replace(/\s+/g, "-")
        .replace(/[^a-z0-9_-]/g, "");
      const data: Record<string, unknown> = {
        page_path: sanitizedPath,
        page_title: formData.page_title,
        page_header: formData.page_header,
        page_subheader: formData.page_subheader || null,
        page_logo: formData.page_logo || null
      };

      if (!isNew && currentPage) {
        data.id = currentPage.id;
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
        toast.success(isNew ? "Page created successfully" : "Page updated successfully");
        if (isNew && result.id) {
          // Navigate to the newly created page
          goto(clientResolver(resolve, `/manage/app/pages/${result.id}`));
        } else if (isNew) {
          // Fallback: go back to pages list
          goto(clientResolver(resolve, "/manage/app/pages"));
        }
      }
    } catch (e) {
      toast.error(isNew ? "Failed to create page" : "Failed to update page");
    } finally {
      saving = false;
    }
  }

  async function addMonitorToPage() {
    if (!currentPage || !selectedMonitorTag) return;

    addingMonitor = true;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "addMonitorToPage",
          data: {
            page_id: currentPage.id,
            monitor_tag: selectedMonitorTag
          }
        })
      });

      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
      } else {
        toast.success("Monitor added to page");
        selectedMonitors = [...selectedMonitors, selectedMonitorTag];
        selectedMonitorTag = "";
      }
    } catch (e) {
      toast.error("Failed to add monitor");
    } finally {
      addingMonitor = false;
    }
  }

  async function deletePage() {
    if (!currentPage || !canDelete) return;

    deleting = true;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "deletePage",
          data: { id: currentPage.id }
        })
      });

      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
      } else {
        toast.success("Page deleted successfully");
        goto(clientResolver(resolve, "/manage/app/pages"));
      }
    } catch (e) {
      toast.error("Failed to delete page");
    } finally {
      deleting = false;
    }
  }

  async function removeMonitorFromPage(monitorTag: string) {
    if (!currentPage) return;

    removingMonitor = monitorTag;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "removeMonitorFromPage",
          data: {
            page_id: currentPage.id,
            monitor_tag: monitorTag
          }
        })
      });

      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
      } else {
        toast.success("Monitor removed from page");
        selectedMonitors = selectedMonitors.filter((t) => t !== monitorTag);
      }
    } catch (e) {
      toast.error("Failed to remove monitor");
    } finally {
      removingMonitor = null;
    }
  }

  // Get available monitors (not already on the current page)
  const availableMonitors = $derived(monitors.filter((m) => !selectedMonitors.includes(m.tag)));

  async function moveMonitor(index: number, direction: "up" | "down") {
    const newIndex = direction === "up" ? index - 1 : index + 1;
    if (newIndex < 0 || newIndex >= selectedMonitors.length) return;

    const updated = [...selectedMonitors];
    [updated[index], updated[newIndex]] = [updated[newIndex], updated[index]];
    selectedMonitors = updated;

    if (!currentPage) return;
    reordering = true;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "reorderPageMonitors",
          data: {
            page_id: currentPage.id,
            monitor_tags: selectedMonitors
          }
        })
      });
      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
      }
    } catch (e) {
      toast.error("Failed to reorder monitors");
    } finally {
      reordering = false;
    }
  }

  // Image upload functions
  async function handleLogoUpload(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    // Validate file type
    const allowedTypes = ["image/png", "image/jpeg", "image/jpg", "image/svg+xml", "image/webp"];
    if (!allowedTypes.includes(file.type)) {
      toast.error("Invalid file type. Allowed: PNG, JPG, SVG, WebP");
      return;
    }

    // Validate file size (max 2MB)
    if (file.size > GC.MAX_UPLOAD_BYTES) {
      toast.error(`File too large. Maximum size is ${GC.MAX_UPLOAD_BYTES / (1024 * 1024)}MB`);
      return;
    }

    uploadingLogo = true;

    try {
      const base64 = await fileToBase64(file);

      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "uploadImage",
          data: {
            base64,
            mimeType: file.type,
            fileName: file.name,
            maxWidth: 256,
            maxHeight: 256
          }
        })
      });

      if (!response.ok) {
        toast.error("Failed to upload logo");
        return;
      }
      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
      } else {
        formData.page_logo = result.url;
        toast.success("Logo uploaded successfully");
      }
    } catch (e) {
      toast.error("Failed to upload logo");
    } finally {
      uploadingLogo = false;
      input.value = "";
    }
  }

  function fileToBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.readAsDataURL(file);
      reader.onload = () => {
        const result = reader.result as string;
        const base64 = result.split(",")[1];
        resolve(base64);
      };
      reader.onerror = (error) => reject(error);
    });
  }

  function clearLogo() {
    formData.page_logo = "";
  }

  function clearSocialPreview() {
    pageSettings.socialPagePreviewImage = "";
  }

  async function handleSocialPreviewUpload(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    const allowedTypes = ["image/png", "image/jpeg", "image/jpg", "image/webp"];
    if (!allowedTypes.includes(file.type)) {
      toast.error("Invalid file type. Allowed: PNG, JPG, WebP");
      return;
    }

    if (file.size > GC.MAX_UPLOAD_BYTES) {
      toast.error(`File too large. Maximum size is ${GC.MAX_UPLOAD_BYTES / (1024 * 1024)}MB`);
      return;
    }

    uploadingSocialPreview = true;
    try {
      const base64 = await fileToBase64(file);
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "uploadImage",
          data: {
            base64,
            mimeType: file.type,
            fileName: file.name,
            maxWidth: 1200,
            maxHeight: 630
          }
        })
      });

      if (!response.ok) {
        toast.error("Failed to upload social preview image");
        return;
      }
      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
      } else {
        pageSettings.socialPagePreviewImage = result.url;
        toast.success("Social preview image uploaded");
      }
    } catch (e) {
      toast.error("Failed to upload social preview image");
    } finally {
      uploadingSocialPreview = false;
      input.value = "";
    }
  }

  async function savePageSettings(source: "display" | "seo") {
    if (!currentPage) return;

    if (source === "display" && (!isHistoryDesktopValid || !isHistoryMobileValid)) {
      toast.error(
        `Days must be a whole number between ${GC.STATUS_HISTORY_DAYS_MIN} and ${GC.STATUS_HISTORY_DAYS_MAX}`
      );
      return;
    }

    if (source === "display") savingDisplaySettings = true;
    else savingSeoSettings = true;
    try {
      const response = await fetch(clientResolver(resolve, "/manage/api"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "updatePage",
          data: {
            id: currentPage.id,
            page_settings_json: JSON.stringify(pageSettings)
          }
        })
      });

      const result = await response.json();
      if (result.error) {
        toast.error(result.error);
      } else {
        toast.success("Page settings saved successfully");
      }
    } catch (e) {
      toast.error("Failed to save page settings");
    } finally {
      if (source === "display") savingDisplaySettings = false;
      else savingSeoSettings = false;
    }
  }

  onMount(() => {
    void fetchPage();
    void fetchMonitors();
    // G4. Skipped for a page that does not exist yet: a domain needs a page_id.
    void loadDomains();
  });
</script>

<div class="container space-y-6 py-6">
  {#if loading}
    <div class="flex items-center justify-center py-12">
      <Spinner class="size-8" />
    </div>
  {:else}
    <!-- Breadcrumb & Header -->
    <div class="flex items-center justify-between">
      <Breadcrumb.Root>
        <Breadcrumb.List>
          <Breadcrumb.Item>
            <Breadcrumb.Link href={clientResolver(resolve, "/manage/app/pages")}>Pages</Breadcrumb.Link>
          </Breadcrumb.Item>
          <Breadcrumb.Separator />
          <Breadcrumb.Item>
            <Breadcrumb.Page>{isNew ? "New Page" : currentPage?.page_title || "Edit Page"}</Breadcrumb.Page>
          </Breadcrumb.Item>
        </Breadcrumb.List>
      </Breadcrumb.Root>
      <div>
        {#if !isNew}
          <Button
            variant="outline"
            target="_blank"
            size="sm"
            href={clientResolver(resolve, `/${currentPage?.page_path}`)}
          >
            View
          </Button>
        {/if}
      </div>
    </div>

    <!-- General Information Card -->
    <Card.Root>
      <Card.Header>
        <Card.Title>General Information</Card.Title>
        <Card.Description>
          {isNew ? "Create a new status page" : "Update page settings"}
        </Card.Description>
      </Card.Header>
      <Card.Content class="space-y-4">
        <!-- Path -->
        <div class="space-y-2">
          <Label for="page-path">
            Path <span class="text-destructive">*</span>
          </Label>
          <Input
            id="page-path"
            type="text"
            bind:value={formData.page_path}
            disabled={!isNew && currentPage?.page_path === ""}
          />
          <p class="text-muted-foreground text-xs">
            {!isNew && currentPage?.page_path === ""
              ? "Home page path cannot be changed"
              : "URL path for the page (e.g., services, infrastructure). Will be made URL-friendly."}
          </p>
        </div>

        <!-- Title -->
        <div class="space-y-2">
          <Label for="page-title">
            Title <span class="text-destructive">*</span>
          </Label>
          <Input id="page-title" type="text" bind:value={formData.page_title} placeholder="Services Status" />
          <p class="text-muted-foreground text-xs">Page title shown in browser tab</p>
        </div>

        <!-- Header -->
        <div class="space-y-2">
          <Label for="page-header">
            Header <span class="text-destructive">*</span>
          </Label>
          <Input id="page-header" type="text" bind:value={formData.page_header} placeholder="Services Status" />
          <p class="text-muted-foreground text-xs">Main heading displayed on the page</p>
        </div>

        <!-- Subheader -->
        <div class="space-y-2">
          <Label for="page-subheader">Page Content</Label>
          <div class="overflow-hidden rounded-md border">
            <CodeMirror
              bind:value={formData.page_subheader}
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
          <p class="text-muted-foreground text-xs">Supports Markdown. Optional content below the header.</p>
        </div>

        <!-- Logo Upload -->
        <div class="space-y-2">
          <Label>Page Logo</Label>
          <div class="flex items-start gap-4">
            <div class="bg-muted flex h-16 w-16 items-center justify-center rounded-lg border">
              {#if formData.page_logo}
                <img
                  src={clientResolver(resolve, formData.page_logo)}
                  alt="Logo"
                  class="max-h-14 max-w-14 object-contain"
                />
              {:else}
                <ImageIcon class="text-muted-foreground h-6 w-6" />
              {/if}
            </div>
            <div class="flex flex-1 flex-col gap-2">
              <div class="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={uploadingLogo}
                  onclick={() => document.getElementById("page-logo-input")?.click()}
                >
                  {#if uploadingLogo}
                    <Loader class="h-4 w-4 animate-spin" />
                    Uploading...
                  {:else}
                    <UploadIcon class="h-4 w-4" />
                    Upload
                  {/if}
                </Button>
                <input
                  id="page-logo-input"
                  type="file"
                  accept="image/png,image/jpeg,image/jpg,image/svg+xml,image/webp,image/heic,image/heif"
                  class="hidden"
                  onchange={handleLogoUpload}
                  disabled={uploadingLogo}
                />
                {#if formData.page_logo}
                  <Button variant="ghost" size="sm" onclick={clearLogo}>
                    <XIcon class="h-4 w-4" />
                  </Button>
                {/if}
              </div>
              <p class="text-muted-foreground text-xs">Optional logo for this page (max 256x256px)</p>
            </div>
          </div>
        </div>
      </Card.Content>
      <Card.Footer class="flex justify-end">
        <Button onclick={savePage} disabled={saving || !isFormValid}>
          {#if saving}
            <Loader class="h-4 w-4 animate-spin" />
            {isNew ? "Creating..." : "Saving..."}
          {:else}
            <SaveIcon class="h-4 w-4" />
            {isNew ? "Create Page" : "Save Changes"}
          {/if}
        </Button>
      </Card.Footer>
    </Card.Root>

    <!-- Monitors Card (only shown for existing pages) -->
    {#if !isNew && currentPage}
      <Card.Root>
        <Card.Header>
          <Card.Title>Page Monitors</Card.Title>
          <Card.Description>Select which monitors to display on this page</Card.Description>
        </Card.Header>
        <Card.Content class="space-y-4">
          <!-- Add Monitor -->
          <div class="flex gap-2">
            <Select.Root type="single" bind:value={selectedMonitorTag}>
              <Select.Trigger class="flex-1">
                {#if selectedMonitorTag}
                  {monitors.find((m) => m.tag === selectedMonitorTag)?.name || selectedMonitorTag}
                {:else}
                  Select a monitor to add
                {/if}
              </Select.Trigger>
              <Select.Content>
                {#each availableMonitors as monitor (monitor.tag)}
                  <Select.Item value={monitor.tag}>{monitor.name} ({monitor.tag})</Select.Item>
                {/each}
                {#if availableMonitors.length === 0}
                  <div class="text-muted-foreground px-2 py-1 text-sm">No available monitors</div>
                {/if}
              </Select.Content>
            </Select.Root>
            <Button onclick={addMonitorToPage} disabled={addingMonitor || !selectedMonitorTag}>
              {#if addingMonitor}
                <Loader class="h-4 w-4 animate-spin" />
              {:else}
                <PlusIcon class="h-4 w-4" />
                Add
              {/if}
            </Button>
          </div>

          <!-- Current Monitors -->
          <div class="space-y-2">
            <Label>Current Monitors</Label>
            {#if selectedMonitors.length > 0}
              <div class="space-y-2">
                {#each selectedMonitors as monitorTag, i (monitorTag)}
                  {@const monitor = monitors.find((m) => m.tag === monitorTag)}
                  <div class="bg-muted flex items-center justify-between rounded-lg p-3">
                    <div>
                      <p class="font-medium">{monitor?.name || monitorTag}</p>
                      <p class="text-muted-foreground text-xs">{monitorTag}</p>
                    </div>
                    <div class="flex items-center gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        onclick={() => moveMonitor(i, "up")}
                        disabled={i === 0 || reordering}
                      >
                        <ArrowUpIcon class="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onclick={() => moveMonitor(i, "down")}
                        disabled={i === selectedMonitors.length - 1 || reordering}
                      >
                        <ArrowDownIcon class="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onclick={() => removeMonitorFromPage(monitorTag)}
                        disabled={removingMonitor === monitorTag}
                      >
                        {#if removingMonitor === monitorTag}
                          <Loader class="h-4 w-4 animate-spin" />
                        {:else}
                          <XIcon class="h-4 w-4" />
                        {/if}
                      </Button>
                    </div>
                  </div>
                {/each}
              </div>
            {:else}
              <div class="text-muted-foreground bg-muted rounded-lg p-4 text-center text-sm">
                No monitors added to this page yet
              </div>
            {/if}
          </div>
        </Card.Content>
      </Card.Root>

      <!-- Page Settings Card -->
      <Card.Root>
        <Card.Header>
          <Card.Title>Custom Domains</Card.Title>
        </Card.Header>
        <Card.Content class="space-y-4">
          <p class="text-muted-foreground text-sm">
            Serve this page on its own hostname. Point the domain&rsquo;s DNS at this instance, then mark it active.
            Certificates are handled by your reverse proxy, not by Kener.
          </p>

          {#if isNew}
            <p class="text-muted-foreground text-sm">Save the page first, then add a domain.</p>
          {:else}
            <div class="flex gap-2">
              <Input
                bind:value={newDomainHost}
                placeholder="status.example.com"
                aria-label="Hostname"
                onkeydown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void addDomain();
                  }
                }}
              />
              <Button onclick={addDomain} disabled={savingDomain || !newDomainHost.trim()}>
                {#if savingDomain}
                  <Loader class="h-4 w-4 animate-spin" />
                {:else}
                  <PlusIcon class="h-4 w-4" />
                {/if}
                Add
              </Button>
            </div>

            {#if domains.length === 0}
              <p class="text-muted-foreground text-sm">
                No custom domains. This page is served under the site address.
              </p>
            {:else}
              <div class="divide-y rounded-md border">
                {#each domains as domain (domain.id)}
                  <div class="flex flex-wrap items-center gap-2 p-3">
                    <span class="font-mono text-sm">{domain.hostname}</span>

                    {#if domain.status === "ACTIVE"}
                      <span class="text-up text-xs font-medium">Active</span>
                    {:else}
                      <span class="text-muted-foreground text-xs font-medium">Pending</span>
                    {/if}

                    {#if domain.is_primary === "YES"}
                      <span class="bg-muted rounded px-1.5 py-0.5 text-xs">Primary</span>
                    {/if}

                    <div class="ml-auto flex items-center gap-2">
                      {#if domain.status === "ACTIVE"}
                        <Button variant="outline" size="sm" onclick={() => setDomainStatus(domain, "PENDING")}>
                          Deactivate
                        </Button>
                      {:else}
                        <Button variant="outline" size="sm" onclick={() => setDomainStatus(domain, "ACTIVE")}>
                          Activate
                        </Button>
                      {/if}
                      {#if domain.is_primary !== "YES" && domain.status === "ACTIVE"}
                        <Button variant="outline" size="sm" onclick={() => makePrimary(domain)}>Make primary</Button>
                      {/if}
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Remove domain"
                        onclick={() => removeDomain(domain)}
                      >
                        <TrashIcon class="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                {/each}
              </div>

              <p class="text-muted-foreground text-xs">
                The <span class="font-medium">primary</span> domain is the one used to build this page&rsquo;s absolute
                links: its RSS feed, its sitemap, its social preview tags, and the entry other pages&rsquo; switchers
                link to. A domain stays <span class="font-medium">pending</span> until you activate it, so a hostname whose
                DNS is not ready yet never starts serving.
              </p>
            {/if}
          {/if}
        </Card.Content>
      </Card.Root>

      <!-- Display Settings Card -->
      <Card.Root>
        <Card.Header>
          <Card.Title>Display Settings</Card.Title>
          <Card.Description>Configure what content is shown on this status page</Card.Description>
        </Card.Header>
        <Card.Content class="space-y-6">
          <!-- Monitor Status History Days -->
          <div class="space-y-4">
            <div>
              <Label class="text-base font-medium">Monitor Status History</Label>
              <p class="text-muted-foreground text-sm">
                Configure how many days of status history to display on the status page
              </p>
            </div>

            <div class="grid grid-cols-2 gap-4">
              <div class="space-y-2">
                <Label for="history-desktop">Desktop (days)</Label>
                <Input
                  id="history-desktop"
                  type="number"
                  step="1"
                  min={GC.STATUS_HISTORY_DAYS_MIN}
                  max={GC.STATUS_HISTORY_DAYS_MAX}
                  bind:value={pageSettings.monitor_status_history_days.desktop}
                  class={isHistoryDesktopValid ? "" : "border-destructive"}
                />
                <p class="text-muted-foreground text-xs">Number of days shown on desktop screens</p>
              </div>
              <div class="space-y-2">
                <Label for="history-mobile">Mobile (days)</Label>
                <Input
                  id="history-mobile"
                  type="number"
                  step="1"
                  min={GC.STATUS_HISTORY_DAYS_MIN}
                  max={GC.STATUS_HISTORY_DAYS_MAX}
                  bind:value={pageSettings.monitor_status_history_days.mobile}
                  class={isHistoryMobileValid ? "" : "border-destructive"}
                />
                <p class="text-muted-foreground text-xs">Number of days shown on mobile screens</p>
              </div>
            </div>
          </div>

          <hr class="border-muted" />

          <!-- Monitor Layout Style -->
          <div class="space-y-4">
            <div>
              <Label class="text-base font-medium">Monitor Layout Style</Label>
              <p class="text-muted-foreground text-sm">Choose how monitors are displayed on the status page</p>
            </div>
            <Select.Root type="single" bind:value={pageSettings.monitor_layout_style}>
              <Select.Trigger class="w-full">
                {#if pageSettings.monitor_layout_style === "default-list"}
                  Default List
                {:else if pageSettings.monitor_layout_style === "default-grid"}
                  Default Grid
                {:else if pageSettings.monitor_layout_style === "compact-list"}
                  Compact List
                {:else}
                  Compact Grid
                {/if}
              </Select.Trigger>
              <Select.Content>
                <Select.Item value="default-list">Default List</Select.Item>
                <Select.Item value="default-grid">Default Grid</Select.Item>
                <Select.Item value="compact-list">Compact List</Select.Item>
                <Select.Item value="compact-grid">Compact Grid</Select.Item>
              </Select.Content>
            </Select.Root>
            <p class="text-muted-foreground text-xs">
              Default is <code class="bg-muted rounded px-1 font-mono">default-list</code>
            </p>
          </div>

          <hr class="border-muted" />

<<<<<<< HEAD
          <!-- G3: Page switcher visibility -->
          <div class="space-y-4">
            <div class="flex items-start justify-between gap-4">
              <div>
                <Label class="text-base font-medium">Show in Page Switcher</Label>
                <p class="text-muted-foreground text-sm">
                  List this page in the switcher shown on every public status page
                </p>
              </div>
              <Switch bind:checked={pageSettings.switcher.listed} aria-label="Show in page switcher" />
            </div>
            <p class="text-muted-foreground text-xs">
              This controls navigation only. Turning it off does not make the page private &mdash; it stays reachable at
              its own address, and anyone with the link can still open it. The switcher itself is enabled site-wide
              under
              <span class="font-medium">Site Configurations</span>.
            </p>
          </div>

          <hr class="border-muted" />

          <!-- G1: Status filtering -->
          <div class="space-y-4">
            <div class="flex items-start justify-between gap-4">
              <div>
                <Label class="text-base font-medium">Status Filter</Label>
                <p class="text-muted-foreground text-sm">
                  Show filter chips so visitors can narrow the page to components at one status
                </p>
              </div>
              <Switch bind:checked={pageSettings.status_filter.enabled} aria-label="Enable status filter" />
            </div>
            <p class="text-muted-foreground text-xs">
              Filtering happens in the browser and issues no extra requests. The chosen status is kept in the URL, so a
              filtered view can be shared during an incident. Chips appear only when there is more than one status on
              the page.
            </p>
          </div>

          <hr class="border-muted" />

          <!-- G2: Group display -->
          <div class="space-y-4">
            <div>
              <Label class="text-base font-medium">Component Grouping</Label>
              <p class="text-muted-foreground text-sm">Group components into collapsible sections by their category</p>
            </div>

            <Select.Root type="single" bind:value={pageSettings.group_display.mode}>
              <Select.Trigger class="w-full">
                {#if pageSettings.group_display.mode === "category"}
                  Group by category
                {:else}
                  No grouping
                {/if}
              </Select.Trigger>
              <Select.Content>
                <Select.Item value="none">No grouping</Select.Item>
                <Select.Item value="category">Group by category</Select.Item>
              </Select.Content>
            </Select.Root>
            <p class="text-muted-foreground text-xs">
              Sections come from each monitor&rsquo;s category, in the order those monitors appear on this page.
              Components with no category are collected into a final <span class="font-medium">Other</span> section.
              This is a visual grouping only &mdash; it is not the same thing as a
              <code class="bg-muted rounded px-1 font-mono">GROUP</code> monitor, which is a component with a status of its
              own.
            </p>

            {#if pageSettings.group_display.mode === "category"}
              <div class="space-y-4 pl-1">
                <div class="flex items-start justify-between gap-4">
                  <div>
                    <Label>Start collapsed</Label>
                    <p class="text-muted-foreground text-sm">Sections are closed when the page first loads</p>
                  </div>
                  <Switch
                    bind:checked={pageSettings.group_display.collapsed_by_default}
                    aria-label="Start sections collapsed"
                  />
                </div>
                <div class="flex items-start justify-between gap-4">
                  <div>
                    <Label>Show section status</Label>
                    <p class="text-muted-foreground text-sm">
                      Each section header shows the worst status among its components
                    </p>
                  </div>
                  <Switch
                    bind:checked={pageSettings.group_display.show_group_summary}
                    aria-label="Show section status"
                  />
                </div>
              </div>
            {/if}
=======
          <!-- Monitor Latency Display -->
          <div class="space-y-4">
            <div>
              <Label class="text-base font-medium">Monitor Latency Display</Label>
              <p class="text-muted-foreground text-sm">
                Choose which values each monitor row shows. SSL monitors always show certificate details.
              </p>
            </div>
            <div class="flex flex-col gap-3">
              <div class="flex items-center space-x-3">
                <Checkbox id="latency-current" bind:checked={pageSettings.monitor_latency_display.current} />
                <Label for="latency-current" class="cursor-pointer">Current</Label>
              </div>
              <div class="flex items-center space-x-3">
                <Checkbox id="latency-avg" bind:checked={pageSettings.monitor_latency_display.avg} />
                <Label for="latency-avg" class="cursor-pointer">Average</Label>
              </div>
              <div class="flex items-center space-x-3">
                <Checkbox id="latency-min" bind:checked={pageSettings.monitor_latency_display.min} />
                <Label for="latency-min" class="cursor-pointer">Minimum</Label>
              </div>
              <div class="flex items-center space-x-3">
                <Checkbox id="latency-max" bind:checked={pageSettings.monitor_latency_display.max} />
                <Label for="latency-max" class="cursor-pointer">Maximum</Label>
              </div>
            </div>
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
          </div>
        </Card.Content>
        <Card.Footer class="flex justify-end">
          <Button onclick={() => savePageSettings("display")} disabled={savingDisplaySettings}>
            {#if savingDisplaySettings}
              <Loader class="h-4 w-4 animate-spin" />
              Saving...
            {:else}
              <SaveIcon class="h-4 w-4" />
              Save Preferences
            {/if}
          </Button>
        </Card.Footer>
      </Card.Root>

      <!-- Social Preview & SEO Card -->
      <Card.Root>
        <Card.Header>
          <Card.Title>Social Preview & SEO</Card.Title>
          <Card.Description
            >Optional social preview image and meta tags for this page. Leave empty to use site defaults.</Card.Description
          >
        </Card.Header>
        <Card.Content class="space-y-4">
          <div class="flex items-start gap-4">
            <!-- Preview -->
            <div class="bg-muted flex h-32 w-64 items-center justify-center rounded-lg border">
              {#if pageSettings.socialPagePreviewImage}
                <img
                  src={clientResolver(resolve, pageSettings.socialPagePreviewImage)}
                  alt="Social preview"
                  class="h-full w-full rounded-lg object-cover"
                />
              {:else}
                <ImageIcon class="text-muted-foreground h-8 w-8" />
              {/if}
            </div>

            <!-- Upload Controls -->
            <div class="flex flex-1 flex-col gap-2">
              <div class="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={uploadingSocialPreview}
                  onclick={() => document.getElementById("page-social-preview-input")?.click()}
                >
                  {#if uploadingSocialPreview}
                    <Loader class="h-4 w-4 animate-spin" />
                    Uploading...
                  {:else}
                    <UploadIcon class="h-4 w-4" />
                    Upload Social Preview
                  {/if}
                </Button>
                <input
                  id="page-social-preview-input"
                  type="file"
                  accept="image/png,image/jpeg,image/jpg,image/webp,image/heic,image/heif"
                  class="hidden"
                  onchange={handleSocialPreviewUpload}
                  disabled={uploadingSocialPreview}
                />
                {#if pageSettings.socialPagePreviewImage}
                  <Button variant="ghost" size="sm" onclick={clearSocialPreview}>
                    <XIcon class="h-4 w-4" />
                  </Button>
                {/if}
              </div>
              {#if pageSettings.socialPagePreviewImage}
                <p class="text-muted-foreground truncate text-xs">{pageSettings.socialPagePreviewImage}</p>
              {:else}
                <p class="text-muted-foreground text-xs">Optional. Leave empty to use site default.</p>
              {/if}
            </div>
          </div>

          <div class="space-y-2">
            <Label for="page-metaPageTitle">Meta Title</Label>
            <Input
              id="page-metaPageTitle"
              type="text"
              bind:value={pageSettings.metaPageTitle}
              placeholder="Custom page title for search engines"
            />
            <p class="text-muted-foreground text-xs">Overrides the default page title in search results</p>
          </div>
          <div class="space-y-2">
            <Label for="page-metaPageDescription">Meta Description</Label>
            <Textarea
              id="page-metaPageDescription"
              bind:value={pageSettings.metaPageDescription}
              placeholder="Custom description for search engines"
              rows={3}
            />
            <p class="text-muted-foreground text-xs">Shown as the snippet text in search engine results</p>
          </div>
        </Card.Content>
        <Card.Footer class="flex justify-end">
          <Button onclick={() => savePageSettings("seo")} disabled={savingSeoSettings}>
            {#if savingSeoSettings}
              <Loader class="h-4 w-4 animate-spin" />
              Saving...
            {:else}
              <SaveIcon class="h-4 w-4" />
              Save
            {/if}
          </Button>
        </Card.Footer>
      </Card.Root>

      <!-- Danger Zone Card (only for non-home pages) -->
      {#if currentPage.page_path !== ""}
        <Card.Root class="border-destructive">
          <Card.Header>
            <Card.Title class="text-destructive">Danger Zone</Card.Title>
            <Card.Description>Irreversible actions for this page</Card.Description>
          </Card.Header>
          <Card.Content class="space-y-4">
            <div class="space-y-2">
              <Label for="delete-confirm">Delete Page</Label>
              <p class="text-muted-foreground text-sm">
                Once you delete a page, there is no going back. Please be certain.
              </p>
              <p class="text-muted-foreground text-sm">
                Type <code class="bg-muted rounded px-1 font-mono">delete {currentPage.page_path || "home"}</code> to confirm:
              </p>
              <Input
                id="delete-confirm"
                type="text"
                bind:value={deleteConfirmText}
                placeholder="delete {currentPage.page_path || 'home'}"
              />
            </div>
          </Card.Content>
          <Card.Footer class="flex justify-end">
            <Button variant="destructive" onclick={deletePage} disabled={!canDelete || deleting}>
              {#if deleting}
                <Loader class="h-4 w-4 animate-spin" />
                Deleting...
              {:else}
                <TrashIcon class="h-4 w-4" />
                Delete Page
              {/if}
            </Button>
          </Card.Footer>
        </Card.Root>
      {/if}
    {/if}
  {/if}
</div>

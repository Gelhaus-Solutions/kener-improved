<script lang="ts">
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import clientResolver from "$lib/client/resolver.js";
  import * as Card from "$lib/components/ui/card/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import { Input } from "$lib/components/ui/input/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import PageSelector from "$lib/components/PageSelector.svelte";
  import LockIcon from "@lucide/svelte/icons/lock";

  // KENER-63. The way into a closed private page (option A1): a card inside the
  // site's own frame. The forms post to /viewer/* and come back here with
  // `?access=` naming what happened.
  interface Gate {
    via: "password" | "viewer";
    pagePath: string | null;
    pageTitle: string | null;
  }

  let { gate }: { gate: Gate } = $props();

  const access = $derived(page.url.searchParams.get("access"));
  const next = $derived(page.url.pathname);

  type Step = "password" | "email" | "code";
  let chosen = $state<Step | null>(null);
  const step = $derived<Step>(
    chosen ??
      (access === "code-sent" || access === "wrong-code" ? "code" : gate.via === "password" ? "password" : "email")
  );

  const errorText = $derived.by(() => {
    if (access === "throttled") return "Too many tries. Wait a few minutes.";
    if (step === "password" && access === "wrong") return "Wrong password.";
    if (step === "code" && access === "wrong-code") return "Wrong or expired code.";
    return null;
  });
</script>

<div class="flex min-h-[60vh] flex-col items-center gap-6 p-4">
  <div class="flex w-full max-w-md justify-start">
    <PageSelector />
  </div>
  <Card.Root class="w-full max-w-md rounded-3xl border bg-transparent shadow-none">
    <Card.Content class="flex flex-col items-center gap-5 pt-10 pb-8 text-center">
      <div class="bg-muted flex size-12 items-center justify-center rounded-full">
        <LockIcon class="text-muted-foreground size-5" />
      </div>
      <h1 class="text-xl font-semibold">{gate.pageTitle ?? page.error?.message}</h1>

      {#if step === "password" && gate.pagePath !== null}
        <form method="POST" action={clientResolver(resolve, "/viewer/unlock")} class="flex w-full flex-col gap-3">
          <input type="hidden" name="page_path" value={gate.pagePath} />
          <input type="hidden" name="next" value={next} />
          <Label for="gate-password" class="sr-only">Password</Label>
          <Input
            id="gate-password"
            name="password"
            type="password"
            autocomplete="current-password"
            placeholder="Password"
            required
            aria-invalid={errorText ? "true" : undefined}
            aria-describedby={errorText ? "gate-error" : undefined}
          />
          {#if errorText}<p id="gate-error" class="text-destructive text-sm">{errorText}</p>{/if}
          <Button type="submit" class="rounded-full">Open page</Button>
        </form>
        <Button variant="link" size="sm" onclick={() => (chosen = "email")}>Sign in with email instead</Button>
      {:else if step === "email"}
        <form method="POST" action={clientResolver(resolve, "/viewer/code")} class="flex w-full flex-col gap-3">
          <input type="hidden" name="next" value={next} />
          <Label for="gate-email" class="sr-only">Email</Label>
          <Input
            id="gate-email"
            name="email"
            type="email"
            autocomplete="email"
            placeholder="you@company.com"
            required
            aria-invalid={errorText ? "true" : undefined}
            aria-describedby={errorText ? "gate-error" : undefined}
          />
          {#if errorText}<p id="gate-error" class="text-destructive text-sm">{errorText}</p>{/if}
          <Button type="submit" class="rounded-full">Email me a code</Button>
        </form>
        {#if gate.via === "password"}
          <Button variant="link" size="sm" onclick={() => (chosen = "password")}>Use the page password</Button>
        {/if}
      {:else}
        <p class="text-muted-foreground text-sm">If this address may read the page, a code is on its way.</p>
        <form method="POST" action={clientResolver(resolve, "/viewer/signin")} class="flex w-full flex-col gap-3">
          <input type="hidden" name="next" value={next} />
          <Label for="gate-code" class="sr-only">6-digit code</Label>
          <Input
            id="gate-code"
            name="code"
            inputmode="numeric"
            autocomplete="one-time-code"
            pattern="[0-9]{6}"
            maxlength={6}
            placeholder="6-digit code"
            class="text-center tracking-[0.3em]"
            required
            aria-invalid={errorText ? "true" : undefined}
            aria-describedby={errorText ? "gate-error" : undefined}
          />
          {#if errorText}<p id="gate-error" class="text-destructive text-sm">{errorText}</p>{/if}
          <Button type="submit" class="rounded-full">Sign in</Button>
        </form>
        <Button variant="link" size="sm" onclick={() => (chosen = "email")}>Use another address</Button>
      {/if}
    </Card.Content>
  </Card.Root>
</div>

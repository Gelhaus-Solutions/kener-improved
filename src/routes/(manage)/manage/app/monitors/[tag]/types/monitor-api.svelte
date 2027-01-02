<script lang="ts">
  import { Input } from "$lib/components/ui/input/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import { Textarea } from "$lib/components/ui/textarea/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import { Switch } from "$lib/components/ui/switch/index.js";
  import * as Select from "$lib/components/ui/select/index.js";
  import Plus from "@lucide/svelte/icons/plus";
  import X from "@lucide/svelte/icons/x";
  import { DefaultAPIEval } from "$lib/anywhere.js";
  import CodeMirror from "svelte-codemirror-editor";
  import { javascript } from "@codemirror/lang-javascript";
  import { githubLight, githubDark } from "@uiw/codemirror-theme-github";
  import { mode } from "mode-watcher";

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let { data = $bindable() }: { data: any } = $props();

  // Initialize defaults if not set
  if (!data.url) data.url = "";
  if (!data.method) data.method = "GET";
  if (!data.headers) data.headers = [];
  if (!data.body) data.body = "";
  if (!data.timeout) data.timeout = 10000;
  if (!data.eval) data.eval = DefaultAPIEval;
  if (data.allowSelfSignedCert === undefined) data.allowSelfSignedCert = false;

  if (data.follow_redirects === undefined) data.follow_redirects = true;
  if (data.max_redirects === undefined) data.max_redirects = 5;
  // I6. Left undefined rather than defaulted to false, so the grandfathering
  // migration can tell "never decided" from "deliberately off". Opening the form
  // on an old monitor and saving it must not silently opt it in.
  if (data.allowPlaintextSecrets === undefined) data.allowPlaintextSecrets = false;

  /**
   * I6. Whether this monitor would be refused at check time.
   *
   * Mirrors `secretTransport.ts` deliberately loosely: it warns on a `$NAME`
   * being *mentioned*, where the server refuses only when one actually resolves.
   * The browser cannot see the server's environment, and a warning that appears
   * when it might apply is far better than one that stays silent because the
   * variable happens to be unset on the machine rendering the page.
   */
  const mentionsSecret = $derived(
    /\$[A-Za-z_][A-Za-z0-9_]*/.test(
      [data.url, data.body, data.proxy, JSON.stringify(data.headers ?? [])].filter(Boolean).join(" ")
    )
  );
  const plaintextUrl = $derived(
    typeof data.url === "string" && data.url.length > 0 && !/^https:\/\//i.test(data.url.trim())
  );
  const wouldRefuse = $derived(mentionsSecret && plaintextUrl && data.allowPlaintextSecrets !== true);

  const methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

<<<<<<< HEAD
  // KENER-76. "any" stands for unset in the pickers.
  const httpVersions = [
    { value: "1.1", label: "HTTP/1.1" },
    { value: "2", label: "HTTP/2" }
  ];
  const tlsVersions = [
    { value: "any", label: "Any" },
    { value: "TLSv1.2", label: "TLS 1.2" },
    { value: "TLSv1.3", label: "TLS 1.3" }
  ];
  const tlsLabel = (v: string | undefined) => tlsVersions.find((o) => o.value === (v || "any"))?.label;
  const setTls = (field: "tls_min_version" | "tls_max_version", v: string) => {
    if (v === "any") delete data[field];
    else data[field] = v;
  };

  function addHeader() {
    data.headers = [...(data.headers || []), { key: "", value: "" }];
=======
  type Headers = Array<{ key: string; value: string }>;
  type HeaderOwner = { headers?: Headers };

  function addHeader(request: HeaderOwner) {
    request.headers = [...(request.headers || []), { key: "", value: "" }];
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
  }

  function removeHeader(request: HeaderOwner, index: number) {
    request.headers = request.headers?.filter((_, i) => i !== index);
  }

<<<<<<< HEAD
  // Warn when a $SECRET env reference would travel over plain http, either to
  // an http:// target (secrets in url/body/headers) or to an http:// proxy
  // (credentials embedded in the proxy url).
=======
  // Off removes the key: the server refuses a token request without a url
  function setTokenRequest(on: boolean) {
    if (!on) {
      delete data.token_request;
      return;
    }
    data.token_request = {
      url: "",
      headers: [],
      body: "grant_type=client_credentials&client_id=$OAUTH_CLIENT_ID&client_secret=$OAUTH_CLIENT_SECRET",
      token_path: "access_token"
    };
  }

  const isPlainHttp = (url: string | undefined) => /^http:\/\//i.test(url ?? "");
  const hasReference = (request: HeaderOwner & { url?: string; body?: string }) =>
    /\$\w+/.test(`${request.url} ${request.body || ""} ${JSON.stringify(request.headers || [])}`);

  // Warn when a $SECRET env reference or an access token would travel over plain http: to an http:// target, an
  // http:// token URL, or an http:// proxy (credentials embedded in the proxy url).
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
  const secretsOverHttp = $derived(
    (isPlainHttp(data.url) && (!!data.token_request || hasReference(data))) ||
      (isPlainHttp(data.token_request?.url) && hasReference(data.token_request)) ||
      (isPlainHttp(data.proxy) && /\$\w+/.test(data.proxy))
  );
</script>

{#snippet headerRows(request: HeaderOwner, title: string, name: string)}
  <div>
    <div class="mb-2 flex items-center justify-between">
      <Label>{title}</Label>
      <Button variant="outline" size="sm" onclick={() => addHeader(request)} aria-label="Add {name}">
        <Plus class="mr-1 size-4" />
        Add Header
      </Button>
    </div>
    {#if request.headers && request.headers.length > 0}
      <div class="space-y-2">
        {#each request.headers as header, index (index)}
          <div class="flex items-center gap-2">
            <Input bind:value={header.key} placeholder="Header Key" aria-label="{name} key" class="flex-1" />
            <Input bind:value={header.value} placeholder="Header Value" aria-label="{name} value" class="flex-1" />
            <Button variant="ghost" size="icon" onclick={() => removeHeader(request, index)} aria-label="Remove {name}">
              <X class="size-4" />
            </Button>
          </div>
        {/each}
      </div>
    {/if}
  </div>
{/snippet}

<div class="space-y-4">
  <div class="grid grid-cols-4 gap-4">
    <div class="col-span-3 flex flex-col gap-2">
      <Label for="api-url">URL <span class="text-destructive">*</span></Label>
      <Input id="api-url" bind:value={data.url} placeholder="https://api.example.com/health" />
      {#if secretsOverHttp}
        <p class="text-xs text-amber-600 dark:text-amber-400">
<<<<<<< HEAD
          $SECRET values are sent in cleartext: the URL or proxy uses plain http://. Use https:// unless the endpoint is
          on a trusted network.
=======
          $SECRET values or the access token are sent in cleartext — the URL, token URL or proxy uses plain http://. Use
          https:// unless the endpoint is on a trusted network.
>>>>>>> 5a6139c975d3685aee50145d1af7b98951ad1174
        </p>
      {/if}
    </div>
    <div class="col-span-1 flex flex-col gap-2">
      <Label for="api-method">Method</Label>
      <Select.Root
        type="single"
        value={data.method}
        onValueChange={(v) => {
          if (v) data.method = v;
        }}
      >
        <Select.Trigger id="api-method" class="w-full">
          {data.method}
        </Select.Trigger>
        <Select.Content>
          {#each methods as method (method)}
            <Select.Item value={method}>{method}</Select.Item>
          {/each}
        </Select.Content>
      </Select.Root>
    </div>
  </div>

  <div class="flex flex-col gap-2">
    <Label for="api-timeout">Timeout (ms)</Label>
    <Input id="api-timeout" type="number" bind:value={data.timeout} placeholder="10000" />
  </div>

  <div class="flex flex-col gap-2">
    <Label for="api-proxy">Proxy URL</Label>
    <Input id="api-proxy" bind:value={data.proxy} placeholder="http://user:$PROXY_PASS@proxy.internal:3128" />
    <p class="text-muted-foreground text-xs">Leave empty to use HTTP_PROXY / HTTPS_PROXY from the environment.</p>
  </div>

  {@render headerRows(data, "Headers", "header")}

  {#if data.method !== "GET" && data.method !== "HEAD"}
    <div class="flex flex-col gap-2">
      <Label for="api-body">Request Body</Label>
      <Textarea id="api-body" bind:value={data.body} placeholder={'{"key": "value"}'} rows={4} />
    </div>
  {/if}

  <div class="flex flex-col gap-2">
    <div class="flex items-center space-x-2">
      <Switch id="api-token-request" bind:checked={() => !!data.token_request, setTokenRequest} />
      <Label for="api-token-request">Get an access token first</Label>
    </div>
    <p class="text-muted-foreground text-xs">
      Kener sends this request before each check that needs a new token, and adds the token to the check as
      "Authorization: Bearer &lt;token&gt;". To put the token in a different place, write {"{{token}}"} in the URL, a header
      or the body above.
    </p>
  </div>

  {#if data.token_request}
    <div class="space-y-4 rounded-md border p-4">
      <div class="flex flex-col gap-2">
        <Label for="api-token-url">Token URL <span class="text-destructive">*</span></Label>
        <Input
          id="api-token-url"
          bind:value={data.token_request.url}
          placeholder="https://auth.example.com/oauth/token"
        />
      </div>

      {@render headerRows(data.token_request, "Token Request Headers", "token request header")}

      <div class="flex flex-col gap-2">
        <Label for="api-token-body">Token Request Body</Label>
        <Textarea id="api-token-body" bind:value={data.token_request.body} rows={3} />
        <p class="text-muted-foreground text-xs">
          $NAME reads the environment variable KENER_VAR_NAME. For a JSON body, add the header Content-Type:
          application/json.
        </p>
      </div>

      <div class="flex flex-col gap-2">
        <Label for="api-token-path">Token Field</Label>
        <Input id="api-token-path" bind:value={data.token_request.token_path} placeholder="access_token" />
        <p class="text-muted-foreground text-xs">
          Where the token is in the JSON answer. Use dots for nested keys, for example data.token.
        </p>
      </div>
    </div>
  {/if}

  <div class="flex items-center space-x-2">
    <Switch id="api-self-signed" bind:checked={data.allowSelfSignedCert} />
    <Label for="api-self-signed">Allow Self-Signed Certificates</Label>
  </div>

  <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
    <div class="flex flex-col gap-2">
      <Label for="api-http-version">HTTP Version</Label>
      <Select.Root
        type="single"
        value={data.http_version || "1.1"}
        onValueChange={(v) => {
          if (v === "2") data.http_version = "2";
          else delete data.http_version;
        }}
      >
        <Select.Trigger id="api-http-version" class="w-full">
          {data.http_version === "2" ? "HTTP/2" : "HTTP/1.1"}
        </Select.Trigger>
        <Select.Content>
          {#each httpVersions as option (option.value)}
            <Select.Item value={option.value}>{option.label}</Select.Item>
          {/each}
        </Select.Content>
      </Select.Root>
    </div>
    <div class="flex flex-col gap-2">
      <Label for="api-tls-min">Minimum TLS Version</Label>
      <Select.Root
        type="single"
        value={data.tls_min_version || "any"}
        onValueChange={(v) => setTls("tls_min_version", v)}
      >
        <Select.Trigger id="api-tls-min" class="w-full">{tlsLabel(data.tls_min_version)}</Select.Trigger>
        <Select.Content>
          {#each tlsVersions as option (option.value)}
            <Select.Item value={option.value}>{option.label}</Select.Item>
          {/each}
        </Select.Content>
      </Select.Root>
    </div>
    <div class="flex flex-col gap-2">
      <Label for="api-tls-max">Maximum TLS Version</Label>
      <Select.Root
        type="single"
        value={data.tls_max_version || "any"}
        onValueChange={(v) => setTls("tls_max_version", v)}
      >
        <Select.Trigger id="api-tls-max" class="w-full">{tlsLabel(data.tls_max_version)}</Select.Trigger>
        <Select.Content>
          {#each tlsVersions as option (option.value)}
            <Select.Item value={option.value}>{option.label}</Select.Item>
          {/each}
        </Select.Content>
      </Select.Root>
    </div>
  </div>
  {#if data.http_version === "2"}
    <p class="text-muted-foreground -mt-2 text-xs">
      HTTP/2 connects directly: no proxy, and redirects are not followed.
    </p>
  {/if}

  <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
    <div class="flex flex-col gap-2">
      <Label for="api-client-cert">Client Certificate</Label>
      <Input id="api-client-cert" bind:value={data.client_cert} placeholder="$CLIENT_CERT" />
    </div>
    <div class="flex flex-col gap-2">
      <Label for="api-client-key">Client Key</Label>
      <Input id="api-client-key" bind:value={data.client_key} placeholder="$CLIENT_KEY" />
    </div>
  </div>
  <p class="text-muted-foreground -mt-2 text-xs">For mTLS: names of environment variables holding the PEM.</p>

  <!-- I6. Shown only when it applies, so it reads as a fact about this monitor
       rather than as standing advice nobody looks at. -->
  {#if mentionsSecret}
    <div class="flex flex-col gap-2 rounded-md border p-3" class:border-amber-500={wouldRefuse}>
      <div class="flex items-center space-x-2">
        <Switch id="api-plaintext-secrets" bind:checked={data.allowPlaintextSecrets} />
        <Label for="api-plaintext-secrets">Allow secrets over plaintext</Label>
      </div>
      {#if wouldRefuse}
        <p class="text-sm text-amber-600">
          This monitor substitutes a secret and its URL is not <code>https://</code>, so the check will be refused
          rather than sending the credential in clear text. Switch the URL to <code>https://</code>, or turn this on if
          the endpoint is genuinely internal.
        </p>
      {:else}
        <p class="text-muted-foreground text-sm">
          On, the credential is sent even over an unencrypted URL and followed through a redirect that downgrades to
          <code>http://</code>. Leave it off unless the endpoint is genuinely internal.
        </p>
      {/if}
      <p class="text-muted-foreground text-xs">
        Also governs whether this monitor may be handed to a remote probe: the probe channel is unencrypted.
      </p>
    </div>
  {/if}

  <div class="flex items-center space-x-2">
    <Switch id="api-follow-redirects" bind:checked={data.follow_redirects} />
    <Label for="api-follow-redirects">Follow Redirects</Label>
  </div>

  <div class="flex flex-col gap-2">
    <Label for="api-max-redirects">Max Redirects</Label>
    <Input
      id="api-max-redirects"
      type="number"
      min="0"
      max="20"
      step="1"
      bind:value={data.max_redirects}
      disabled={!data.follow_redirects}
    />
  </div>

  <div class="flex flex-col gap-2">
    <Label for="api-eval">Custom Eval Function</Label>
    <div class="rounded-md border">
      <CodeMirror
        bind:value={data.eval}
        lang={javascript()}
        theme={mode.current === "dark" ? githubDark : githubLight}
        styles={{
          "&": {
            fontSize: "14px",
            height: "300px"
          }
        }}
      />
    </div>
    <p class="text-muted-foreground mt-1 text-xs">
      Function receives (statusCode, responseTime, responseRaw, modules) and should return {`{ status, latency }`}. It
      runs in a sandbox with no Node.js features such as fetch or process.
    </p>
  </div>
</div>

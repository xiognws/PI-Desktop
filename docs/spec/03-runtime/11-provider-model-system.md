# 11. Provider & Model System

## 1. Goal

Pi-Workspace must support **all major market model vendors and models** that users commonly need, without hardcoding a tiny allowlist as product ceiling.

Strategy:

> **Universal provider coverage via models.dev model metadata + pi-ai transport adapters + OpenAI-compatible escape hatch.**

We do **not** re-implement every vendor SDK ourselves.  
We standardize on pi’s multi-provider layer and add product-level configuration, catalog, and UX.

## 2. Coverage principle

### Must support
1. First-party major vendors
2. Popular aggregators / gateways
3. Any OpenAI-compatible endpoint
4. User-defined custom providers
5. Continuous model catalog refresh

### Product promise
- Users can connect practically any mainstream vendor/model available through:
  - native pi provider integrations
  - OpenAI-compatible APIs
  - custom provider definitions

### Explicit non-promise
- Guaranteeing every obscure vendor’s proprietary non-standard protocol without an adapter
- Shipping offline full world-model matrix forever without catalog updates

## 3. Architecture

```text
Settings / UI
  → ProviderConfigStore (Rust host DB)
  → AgentRuntime (Node/pi)
      ├─ built-in vendor providers (via pi-ai)
      ├─ openai-compatible provider
      └─ custom provider definitions
  → ModelCatalogService
      ├─ models.dev snapshot (published chat metadata)
      ├─ runtime/provider discovery (IDs only for custom/dynamic models)
      └─ Rust-owned provider cache
```

## 4. Provider types

| type | description | examples |
|---|---|---|
| `native` | first-class vendor integration via pi-ai | openai, anthropic, google, bedrock, mistral, etc. |
| `openai_compatible` | any OpenAI Chat Completions/Responses compatible gateway | OpenRouter, Together, Groq, Fireworks, DeepSeek, local gateways, corporate proxies |
| `custom` | user-defined provider based on known protocol profile | private deployments, regional gateways |

Protocol profiles (MVP):

1. `openai`
2. `anthropic`
3. `google`
4. `openai_compatible`
5. `bedrock` (if enabled by runtime support)
6. `custom_http` (advanced/experimental later)

OpenCode Go is exposed as a named `opencode_go` API-style preset. It remains
inside the `openai_compatible` provider path: the preset fixes the endpoint to
`https://opencode.ai/zen/go/v1`, uses Bearer API-key authentication, discovers
models from `/models`, and sends chat turns through pi-ai's OpenAI Chat
Completions adapter. It does not create a second transport or a closed model
allowlist. Agent-runtime injects OpenCode routing headers on every LLM
request (session turns, subagents, context-compaction summaries, prompt
enhancement, and plugin one-shots): `x-opencode-session` is the durable
conversation id (or a per-call UUID when the caller has no session),
`x-opencode-client` is `pi-desktop`, and `User-Agent` is
`pi-desktop/<APP_VERSION>` unless the row sets `headers["User-Agent"]`. A custom OpenAI-compatible row whose base URL
host is `opencode.ai` receives the same headers. pi-ai is not relied on to
emit `x-opencode-session`. Each provider row (AI service or OAuth account)
may set optional `headers`; empty keeps adapter defaults. A fetch wrapper is
the last writer so Codex and Anthropic cannot overwrite them. pi-ai's Google
adapters (`google-generative-ai`, `google-vertex`) reject any `fetch` that is
not `globalThis.fetch`, so a request bound for them carries none — the merged
`headers` still reach the SDK client — and a caller-supplied `fetch` is cleared
rather than wrapped (issue #1072). Because those adapters never see the wrapper and never call
`onResponse`, such a row reports no captured HTTP status and no captured
transport cause: `Retry-After` falls back to the bounded backoff ladder, and
the issue-234 transport diagnostics and rebuild do not fire for it.

Session identity follows the endpoint's owner. On `openai-completions` and
`anthropic-messages`, a row whose base URL host is not a published vendor host
receives the session-affinity headers and, on Chat Completions, a
`prompt_cache_key` body key. Custom Chat Completions defaults to the adapter's
`openai-nosession` format: `x-session-affinity` and `x-client-request-id`,
without the `session_id` header rejected by strict gateways (issue #2278).
Explicit model `compat` settings still take precedence. A custom
`openai-responses` row keeps the
adapter's existing session headers and cache key, and also receives the
hyphenated `x-session-affinity` alias so a reverse proxy can route it after
dropped underscore headers. A published vendor host and the OpenCode path
keep their current request bytes (issue #1634;
`03-runtime/02-agent-runtime.md` §6.3).

When an OAuth vendor is rebuilt around a local provider-row id, runtime keeps
the native pi-ai transport metadata instead of treating the row as a generic
OpenAI endpoint. GitHub Copilot requests retain the pinned model's IDE identity
headers, including `Editor-Version`, `Editor-Plugin-Version`, and
`Copilot-Integration-Id`; agent-runtime adds the context-sensitive
`X-Initiator`, `Openai-Intent`, and image-request header. The local row id still
owns auth binding and transcript identity, and user-supplied provider headers
remain the final override.

Copilot Anthropic Messages (Claude) requests carry the per-request OAuth token
as `Authorization: Bearer` with `X-Api-Key` removed, because pi-ai
only selects Copilot Bearer auth when `model.provider` is `github-copilot`.
OpenAI-style Copilot wire APIs keep signing the token as the request key; all
wires retain per-request auth resolution and the account-specific `baseUrl`.

Zhipu / GLM and Z.AI are named OpenAI-compatible endpoint presets among a
short preset-backed Service list of first-party vendors (including Xiaomi).
The add-provider Service picker persists the matching provider `vendorKey` and uses the published endpoint without
showing Name, Base URL, or API format on the named-service path. Chat turns
still use the selected pi-ai adapter (`chat_completions`, `responses`,
`anthropic_messages`, `google_generative_ai`, or `opencode_go`). Zhipu / Z.AI
Completions requests use `thinkingFormat: "zai"` and `zaiToolStream: true`.
DeepSeek-family Completions requests set
`requiresReasoningContentOnAssistantMessages: true` when the row's `vendorKey`,
base URL, model id, or catalog `family` identifies DeepSeek. pi-ai only
auto-detects `provider === "deepseek"` or a `deepseek.com` URL, and Pi-Workspace
stores a UUID as `model.provider`, so aggregators and custom gateways would
otherwise omit `reasoning_content` on assistant turns that produced no thinking.
Non-official DeepSeek endpoints also set `requiresNonEmptyReasoningReplay` so
missing reasoning is filled with a documented placeholder instead of `""`
(OpenCode / third-party relays reject empty echoes after compaction; see
ADR 0256 / #296). Official `deepseek.com` rows keep empty-string fill (#223).
Every replayed assistant row carries one reasoning field, named after the
newest row with real reasoning; real reasoning under another name is moved to
it, so only rows with no reasoning are filled, and a leading echo of the
placeholder in stored thinking is neither shown nor replayed (D677, #1945).
Relay rows set `supportsReasoningEffort: false` because DeepSeek-family relays
were reported rejecting the generic OpenAI `reasoning_effort` field (#1664).
Official `deepseek.com` rows leave the flag to pi-ai, which sends
`reasoning_effort` (low / high / max) next to `thinking: {type: "enabled"}` as
DeepSeek documents, so the selected thinking level reaches the wire (#1821,
D672). An explicit per-model `supportsReasoningEffort` selection (`send` or
`omit`) still overrides this automatic rule on either kind of row. The overlay
does not change `thinkingFormat`.

Anthropic Messages requests set `forceAdaptiveThinking: true` when the
models.dev record publishes a reasoning `effort` option and no
`budget_tokens` option (for example Opus 4.7+, Opus 5.x, Fable). Those models
reject `thinking.type=enabled` with HTTP 400, and the model's published
reasoning options determine that wire shape.
Models that still publish `budget_tokens`, including those that also publish
`effort`, keep budget thinking by default. A reasoning-enabled non-OAuth
generic model config with no `thinkingProtocol` or reasoning options
also defaults to adaptive thinking when its id contains `claude` and the wire
API is Anthropic Messages; this covers unpublished Claude relay ids whose
metadata is missing. Live-only OAuth vendor rows keep their existing fallback.
An explicit `ModelBinding.thinkingProtocol` selection (`legacy` or `adaptive`)
takes priority, followed by an explicit per-model
`compat.forceAdaptiveThinking` value, then catalog metadata or the Claude-id
fallback. For catalog-published models, model settings display the protocol
derived from the same effort/budget metadata.

An Anthropic Messages row the catalog cannot identify (for example a custom
gateway URL serving an id several publishers list) still falls back to the
generic model shape, but takes `reasoning_options` and the derived
`thinkingLevelMap` from Anthropic's own models.dev record when that record
has exactly the same model id. Which thinking shape a Claude id accepts is a
property of the model, not of the deployment, so only those two fields
transfer; limits and modalities stay generic, and aliases, renamed ids, other
wire APIs, and non-Claude ids served over the Anthropic protocol are unchanged
(#990).

## 5. Built-in vendor matrix (ship intent)

> Chat model metadata follows the bundled/in-memory models.dev catalog. Provider
> adapters, OAuth identities and wire transport remain available through pi-ai,
> and the OpenAI-compatible path stays open for unpublished models.

The bundled catalog is a default, not a fixed list: `<data>/components/models.dev/api.json`
replaces it when present (ADR 0397 § component overlays). That is how a
deployment points the app at a private gateway's model metadata without
rebuilding — deleting the file restores the shipped catalog.

### Tier A — always exposed in UI
- OpenAI
- Anthropic
- Google Gemini
- OpenAI-Compatible (generic)

### Tier B — expose when runtime supports / enable by default if present in pi-ai
- AWS Bedrock
- Azure OpenAI / OpenAI on Azure
- Mistral
- xAI
- DeepSeek
- Groq
- Together
- Fireworks
- Cohere
- Perplexity
- OpenRouter
- Moonshot / Kimi
- Zhipu / GLM
- MiniMax
- Baichuan
- Qwen / DashScope
- 01.AI / Yi
- SiliconFlow
- NVIDIA NIM
- Ollama (local)
- LM Studio (local OpenAI-compatible)
- vLLM / TGI / LocalAI / LiteLLM gateways (via OpenAI-compatible)

### Tier C — user custom
Any vendor not listed but reachable by:
- OpenAI-compatible base URL
- custom headers
- custom auth scheme

## 6. Model support policy

### 6.1 No hard model allowlist ceiling
Pi-Workspace must not permanently restrict users to a short fixed model list.

### 6.2 Catalog responsibilities

1. The bundled and explicitly refreshed models.dev snapshot owns published
   chat-model limits, modalities, reasoning metadata, display names and prices.
   The selected provider's official record has priority; if it has no record,
   another publisher is used only when the exact match is safe and unambiguous.
   The resolver uses the application's named publisher/endpoint identities;
   it does not claim a fixed 39-provider set when the checked-in preset keys
   and aliases do not produce that count.
2. Startup is cache-only and disables ambient environment/file credentials.
   models.dev requests carry no provider credentials. Each configured OAuth
   account has its own Host credential store; same-vendor rows cannot borrow
   one another's credentials.
3. Live endpoint/account discovery owns the selectable IDs. A successful OAuth
   list governs available chat models; a failed list preserves the last usable
   IDs. A live-only ID without a models.dev record stays generic; it never
   inherits chat limits, reasoning or price from a pi-ai sibling.
4. Settings exposes published metadata separately from explicit binding
   overrides. Effective chat limits and thinking are resolved for sessions,
   delegates and compaction. Explicit user limits remain pinned, and no saved
   data is rewritten.
5. Chat, image and classifier models are selected by operation type even when
   they share a model ID. pi-ai remains responsible for OAuth, wire identity,
   transport and typed non-chat operations that models.dev does not describe.
   Pi-Workspace's optional Jev integration uses pi-ai's built-in
   `typesafe/jev-latest` classifier directly; it is never listed or selectable
   as a chat provider/model, and it owns no provider row even though it is
   added from the same service chooser. The key is checked against TypeSafe
   over that same System One address before settings keeps it, so a saved key
   and an explicit Jev setting together mean Agent mode receives the on-demand
   `JevClassify` tool.
6. Free-form IDs remain configurable. Conservative generic metadata applies
   when no published model matches; explicit user overrides remain supported.
   Unknown relay metadata uses exact final-segment matching and an unambiguous
   publisher. Conflicting third-party records stay generic. No deployment,
   date or thinking suffix is removed to manufacture a match.
7. Settings catalog refresh calls models.dev explicitly. The bundled snapshot
   provides reproducible offline metadata. Refresh does not replace endpoint
   discovery or account entitlements.
8. PDF capability remains metadata; attachments use bounded file references
   until the runtime supports a native PDF content block. Image capability is
   resolved against the effective selected binding before transport.

### 6.3 Model families to cover
Catalog and custom model entry must support common capability classes:

- text chat / coding models
- reasoning / thinking models
- long-context models
- vision / multimodal input models
- tool-calling capable models
- JSON/structured output capable models (where provider supports)

### Hosted-search message and budget contract

- Search content and progress events are declared adapter types, not disguised
  client tool calls. A search result or Responses search item does not require
  `name` or `arguments`. Existing replay records remain compatible: a stored
  record this app wrote without replay ids degrades to "no replay" for that
  message instead of failing the turn, so pre-upgrade history stays usable.
- Replay and token estimation share the search-phase interpretation. Valid
  usage covers its prefix once; zero or invalidated usage triggers a complete
  estimate which includes search replay data. Display rounds and streaming
  scratch must not duplicate that data. Estimates are not billing guarantees.
  This applies to main-agent and native pi-session compaction as well as output
  budgets. When a target model is known, estimates follow that adapter's existing
  model-switch replay boundary. Compaction serialization includes search replay
  projections in the summary request, without treating them as client tool calls.
  The compacted prefix becomes a generated text summary; raw search in the
  retained tail follows the existing replay policy. No lossless summary is promised.
- Rebuilding an unchanged context must preserve system-prefix semantics.
  Actual instruction or tool-declaration changes remain visible to usage
  validation. System sections and tool additions/removals cannot be discarded.
- Search followed by a local tool, Task, a new user prompt, or restart recovery
  must exercise the same contract. Dependency upgrades must run the offline
  adapter and bundled-sidecar continuation regressions, not only UI tests.

## 7. Configuration schema

```ts
type ProviderAuthKind =
  | "api_key"
  | "api_key_and_base_url"
  | "bearer"
  | "azure_api_key"
  | "aws_sdk_default"
  | "custom_headers"
  | "oauth" // vendor subscription account, credential owned by Electron main
  | "none" // local no-auth

type ProviderConfig = {
  id: string                    // uuid/ulid
  name: string                  // display name
  vendorKey: string             // openai/anthropic/google/openrouter/custom/...
  type: "native" | "openai_compatible" | "custom"
  protocol: "openai" | "anthropic" | "google" | "openai_compatible" | "bedrock" | "custom_http"
  enabled: boolean
  baseUrl?: string
  authKind: ProviderAuthKind
  secretRef?: string            // pointer into secret store
  headers?: Record<string, string> // optional outbound headers; empty keeps adapter defaults
  apiStyle?:
    | "chat_completions"
    | "opencode_go"
    | "responses"
    | "anthropic_messages"
    | "google_generative_ai"
    | "openai_codex_responses" // vendor account only
    | "pi_messages"            // vendor account only
    | "auto"
  compatibility?: {
    supportsTools?: boolean
    supportsVision?: boolean
    supportsStreaming?: boolean
    supportsReasoning?: boolean
    supportedThinkingLevels?: ThinkingLevel[]
  }
  defaultModelId?: string
  models: ModelBinding[]        // selected models and per-model settings
  createdAt: string
  updatedAt: string
}

type UserModelConfig = {
  id: string                    // provider-local model id/slug
  displayName: string
  providerId: string
  contextWindow?: number
  maxOutputTokens?: number
  capabilities?: Array<"text" | "tools" | "vision" | "reasoning" | "json">
  pricingHint?: string
  hidden?: boolean
}

type ModelBinding = {
  id: string
  contextWindow: number
  /** Where `contextWindow` came from; absent on records older than the marker,
   * which then resolve through the historical rule (see
   * `13-model-catalog-and-selection.md` §9.1). */
  contextWindowSource?: "catalog" | "user"
  maxTokens: number
  thinkingLevels: ThinkingLevel[]
  defaultThinkingLevel: SessionThinkingLevel | null
  thinkingProtocol?: "legacy" | "adaptive"
  availableForSubagents?: boolean // opt-in for AI-driven delegation
  fastModeAllowed?: boolean // opt-in for the session /fast switch (ADR 0334)
}

type SelectedModelRef = {
  providerId: string
  modelId: string
}

type ThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
```

The compatibility fields above are retained as a persisted-schema compatibility
surface for older clients. Pi-Workspace no longer reads them as runtime model
overrides. `ModelInfo` reasoning support and supported thinking levels describe
the resolved models.dev record; effective provider/session capability comes from
the exact `ModelBinding`. Unknown free-form ids start with the generic shape and
no inferred reasoning capability; an empty binding level array is the generic
seed, while a non-empty explicit binding may opt into or disable levels.

The provider dialog persists one `ModelBinding` for every selected model. The
first binding is the effective model for current conversations and legacy
runtime consumers. Conversation-level model switching and routing across the
array remain future work. A legacy provider with only `defaultModelId` is
materialized as one fallback binding on host read and upgraded to `models` on
the next provider write.

`ModelBinding.fastModeAllowed` (boolean, default false, ADR 0334): lets the
session `/fast` switch request OpenAI's priority service tier
(`service_tier: "priority"`) for this model. Model settings enable the checkbox
only for Responses wires: `openai_codex_responses` (ChatGPT subscription; the
tier spends plan limits faster) and `responses` (billed per token at the tier's
higher price; a relay may ignore or rebill the field). The launcher sends
`fastMode: true` to the sidecar only when the session switch is on and the
stored binding allows it; the runtime adds the field to main-turn requests whose
resolved wire is `openai-codex-responses` or `openai-responses`. Subagents,
compaction, and one-shot requests keep the default tier. A trusted extension
that moves the runtime to one of its own models clears the switch, because that
model has no binding to opt in; the next launch re-applies it from the
session's stored binding.

`ModelBinding.availableForSubagents` (boolean, default false): opt-in flag that
makes the model available for AI-driven subagent delegation. When enabled, the
model appears in the delegation catalog injected into the parent agent's system
prompt. The parent agent can then select it via the Task tool's `model`
parameter. Resolving a model for a definition pin does not imply this opt-in.
The launch payload carries the permitted override keys separately as
`subagentModelKeys`; definition-only bindings remain available solely through
normal pin resolution, including when `Task.model` repeats that definition's
own pin key. On-demand matching uses unique provider id/vendor/name lookup and
must not overwrite a pin with another account's credentials. If vendor/model aliases collide across accounts, the
opted-in account uses its exact provider ID as the override key. Selection priority remains Task.model → definition pin
→ session model (D278; ADR subagent-model-opt-in). The opt-in governs every entry point that lets the AI pick a model
for delegated work, not only `Task.model`: a `session/collaboration/spawn` `modelKey` naming a model without it is
refused with `PERMISSION_DENIED`, while omitting the key, or naming the default model's own key, still inherits.

## 8. Secrets

- API keys stored via secure storage (`SECRET_*` APIs)
- Provider config stores only `secretRef` / hasSecret boolean
- Renderer never receives raw key in list APIs
- Optional key validation call: `providers.testConnection`
- A vendor-account row stores an OAuth grant instead of a key; `hasSecret`
  covers either credential and `hasOauth` distinguishes them (§8a)

## 8a. Vendor-account (OAuth) providers

A provider row can be authenticated by a vendor subscription — Claude Pro/Max,
ChatGPT Plus/Pro, Copilot and the rest of pi-ai's OAuth vendors — instead of a
pasted key (ADR 0095, D237, D240). The offered vendors are derived from
`models.getProviders().filter(p => p.auth.oauth)`, so the list follows the pin
rather than a hardcoded table, and `registerBunOAuthFlows()` runs once at
startup because pi-ai loads flows through a dynamic import electron-vite
cannot bundle.

Electron main owns the login conversation and the credential; the renderer sees
only events and a non-secret account label. Every login creates a fresh provider
row with `authKind: "oauth"`; the row id is the account identity even when
several rows share the same `vendorKey`. Electron main creates one pi-ai model
collection and one `CredentialStore` scope per row, mapping the vendor id to
`secret:provider:<rowId>:oauth`. It then fills `baseUrl`, `apiStyle` and
`defaultModelId` from that account's own catalog. A vendor catalog response
contains every local row as an account, including disconnected/orphaned rows so
the user can remove them explicitly.

Request auth is resolved **per request**, not at launch:

```text
sidecar request
  → runtime provider binding (`resolveAuth` injected at launch)
  → host-proxy `provider.resolveAuth` { sessionId, providerId }
  → Electron main (answered locally, never forwarded to host-core)
      · binding table check → PROVIDER_NOT_BOUND on a mismatch
      · row-scoped pi-ai `models.getAuth(vendorKey)` → refresh under that row's lock only if expired
  → short-lived ModelAuth { apiKey?, headers?, baseUrl? }
```

Two consequences worth stating: a vendor access token lives about an hour, so
nothing may be cached in the payload or the runtime; and because the row's
`apiKey` stays `""` and the injected resolver is a function, runtime identity
(`matches()`) is stable, so an OAuth session reuses its warm runtime across
turns instead of rebuilding it. The sidecar therefore never holds the refresh
token, and holds an access token only for the provider its session is bound to.

Model discovery for such a row reads the signed-in account's own model list,
and the connection test still proves the account by resolving auth. pi-ai
(`models.getAvailable`, including that vendor's `filterModels`) is the fallback
when the account request fails or the payload is not a model list. The probe
is the endpoint that vendor actually publishes:

- ChatGPT Plus/Pro (`openai-codex`): `GET {base}/codex/models?client_version=…`,
  with the account id taken from the access token. The endpoint requires
  `client_version` and hides models whose minimum Codex client is newer, so
  the value is a pinned Codex CLI version (`CODEX_MODELS_CLIENT_VERSION`) that
  is bumped when an account model goes missing. A `{ data: [...] }` payload is
  not accepted. A newly published id such as `gpt-6-luna` is selectable
  without a client update when that response includes it.
- GitHub Copilot: `GET {base}/models` with the pinned IDE identity headers and
  `X-GitHub-Api-Version`. Only ids with `model_picker_enabled === true` (and
  not policy-disabled) are kept. An id the pin does not know is added only when
  its family already maps to one wire API.
- Anthropic: `GET {base}/v1/models` with the Claude Code OAuth headers
  (`x-app: cli`, OAuth beta) when the token is an OAuth access token.
- Kimi, Meta, xAI and OpenRouter: `GET {base}/models` (Anthropic-style `/v1`
  for Kimi). xAI still drops image and video generators.
- Radius keeps its gateway catalog refresh and is not probed again.

A failed account request logs the HTTP status and a short, single-line
excerpt of the response body with the request's credentials and any
token-shaped value removed, so an upstream contract change is diagnosable
from the provider log.

Image, video, speech and embedding ids are dropped from chat-model discovery. A
live-only chat ID without a models.dev record keeps generic limits and thinking
metadata; it never inherits those fields from a Pi sibling. Published
models.dev reasoning options determine supported levels and wire effort, while
the selected pi-ai adapter still handles transport. Pi's OAuth account list
cannot add an id the account endpoint did not return. A vendor
may span wire APIs — Copilot serves Anthropic, Chat Completions and Responses
models — so the row's `apiStyle` follows the selected model.
Deleting a row calls the normal host `providers.delete` path, which removes its
OAuth secret and metadata; it never logs out or deletes another row with the
same vendor key.

### Anthropic token endpoint rate limits

Every token request sends pi-ai's own `User-Agent` (`pi (<platform> <release>;
<arch>)`). Electron Main replaces the global `fetch` with `net.fetch`, whose
default is Chromium's browser `User-Agent`; the token endpoint answers browser
and `claude-code/` agents with a 429 `rate_limit_error` on every attempt, so
without an explicit agent sign-in could never succeed (issue #1337). A custom
`User-Agent` on the provider row still overrides it.

The pinned pi-ai 1.1.0 patch gives Anthropic authorization-code exchange and
refresh a shared, bounded token-request policy: retry only an explicit HTTP
429, at most three total requests. Wait at least 1 s then 2 s, or longer when
`Retry-After` gives delta seconds or an HTTP date. A server delay beyond the
remaining budget ends the attempt; it is never shortened to fit. Malformed or
missing hints use the bounded exponential fallback.

One 30 s helper deadline covers requests, response-body reads and waits, and
all use the original caller signal. An earlier caller deadline wins; pi-ai's
existing refresh operation has a 15 s limit inside the credential-store lock.
Cancellation also stops pending waits. The patch does not move refresh outside
that lock: failed attempts leave the stored credential unchanged, and a
successful rotated grant is written once.

Network failures, interrupted bodies, 5xx and `invalid_grant` are not replayed:
the result of a non-idempotent token request may be ambiguous. An explicit
`invalid_grant` stops even if a response is labelled 429. HTTP/token-JSON
failures expose a bounded recovery message rather than raw response bodies,
URLs or embedded stacks. Login guidance tells the user to wait, close the
failed dialog and start sign-in again; refresh guidance suggests waiting before
retrying and signing in again if the problem continues. HTTP 429 alone does
not prove whether a code was consumed, so no expiry claim is made.

This uses the existing repository dependency-patch mechanism; OAuth endpoints,
PKCE, credential ownership, IPC and storage schemas are unchanged.

## 8b. Built-in (in-app) providers

A built-in provider serves its models from a gateway the desktop application
itself runs, so the provider exists before the first turn and needs no endpoint
typed by the user. WorkBuddy is the first one; the seam, not the vendor, is what
this section fixes.

### 8b.1 The descriptor seam

```text
apps/desktop/electron/main/providers/
  types.ts            InAppProvider: id, label, defaultPort, healthPath,
                      openaiBasePath, product, creditsPath?
  in-app-providers.ts supervisor: start, readiness, port, stop, row registration
  workbuddy/          the gateway, copied from the plugin's MIT bridge
```

`product` is the vendor path segment the gateway's routes carry, not a display
name. `creditsPath` is optional: a provider without it has no credit surface at
all. Adding provider N is one descriptor, one module and one registry line —
the row lifecycle, settings validation and the credit read are shared.

Session resolution, model metadata, transport and secrets are unchanged: an
in-app provider is an ordinary `openai_compatible` row (ADR 0012, §16) whose
endpoint the application owns.

### 8b.2 Lifecycle

1. At boot, after settings load and before any session can select a provider,
   the supervisor reads `inAppProvider.<id>.enabled` and
   `inAppProvider.<id>.port`. The boot is a **refresh, never a resume**: any
   gateway handle, port, registered row id, failure text and cached balance a
   previous run left behind is discarded first, and the gateway is started from
   scratch. Nothing inherited is trusted — an inherited gateway keeps the
   previous run's session, and a model request against it fails in a way the
   runtime answers by retrying.
2. Enabled: it starts the gateway on that loopback port and probes
   `GET /healthz` until it answers. Only an answering probe makes the provider
   `ready`. The row's endpoint and loopback key are written as soon as it
   answers — before the model list is read — because the row is what every
   session dials, and it still names the port a previous boot used. A slow model
   list therefore cannot leave the provider answering transport errors against a
   loopback port nothing is listening on.
3. Disabled: no gateway process, and the row is reported disabled.
4. A port another process already holds is not a failure: the supervisor binds
   the next free port and rewrites the row there, because a gateway that cannot
   start leaves the row pointing at a listener whose loopback key it does not
   hold. The port that answered is also written back to
   `inAppProvider.<id>.port`, so the next boot asks for it first instead of
   walking the same drift again. Any other start failure is reported as a state
   — the row stays disabled and carries the reason — not as a crash.
5. Stop happens during shutdown, before host RPC closes, so no gateway outlives
   the application.
6. A gateway that exits on its own is started again. It is a child process, so
   it can disappear without anybody asking — a crash, an out-of-memory kill, the
   bridge giving up on the desktop sign-in — and the row it backs stays selected
   in existing sessions. Leaving it dead means every request on that provider
   answers `ECONNREFUSED` until the user restarts the application, which is
   precisely what the supervisor exists to prevent. The supervisor watches the
   process exit and restarts it after 1 s, 5 s, 20 s and then once a minute,
   rewriting the row from the port that actually answered. A gateway that stays
   up for a minute resets that ladder; a gateway the user switched off is left
   down, and the exit of a handle that a refresh or a shutdown already replaced
   never restarts anything. A start that fails is treated the same way — the boot
   failure and the cold-start retry each take a rung, so a gateway whose bridge is
   not ready yet keeps being attempted instead of waiting for the user to toggle
   the switch — and it is reported at error level with the reason, which the
   settings card shows.
7. Model discovery is its own step, and it is not a start failure. The list is
   read once from `GET {base}/models`; a read that answers nothing, or that runs
   out of time, leaves the gateway serving and arms a re-read after 5 s, 15 s,
   30 s and then once a minute. Neither the process nor the row's endpoint is
   touched. The bridge answers that route only after resolving the desktop
   sign-in and fetching the vendor's catalog, so a slow list is a fact about the
   link rather than about the gateway, and restarting the process for it is what
   once cost ten minutes of the provider being offline.
8. One provider owns one gateway. A start is serialised per provider, so the
   boot pass and the restart a failed boot arms cannot both spawn one, and a
   handle that is replaced is stopped first: a handle dropped without being
   stopped keeps its port for the rest of the session, and the provider can then
   never bind its default port again.
9. A turn waits for the gateway before it resolves the provider. The launch
   freezes the row's endpoint for the whole turn, so a prompt that resolves it
   during a boot would dial the port the previous run used and fail as a
   transport error while the gateway it wanted was still starting. The prompt
   path therefore waits for the enabled gateways to serve first, for at most
   30 s: immediate in the steady state, reported at info when it lasts a second
   or more, and abandoned with a warning — a gateway that will not start must
   fail the turn with the provider's own error, not hold the composer.

The row registration is an idempotent upsert performed on every boot: create the
row when it is absent, update the fields the application owns when it is
present, and on the startup refresh re-assert the endpoint, the loopback key and
the published model list — they describe the process that just started, not the
one that was running when the row was stored. A model list that has not arrived
is not written: the bindings the row already carries stay, so an unanswered read
cannot empty the model picker. Fields the user owns — the model
choice, limits marked `…Source: "user"`, capability overrides, custom headers —
are never rewritten, so an upgrade does not reset a session's model.

### 8b.3 Reserved ownership

An in-app provider's row carries the reserved `owner_plugin_id`
`builtin:workbuddy`. The `builtin:` prefix belongs to the application and is not
a plugin namespace, so a manifest cannot claim it; plugin-declared rows keep
their own shape (plugin id, row id `plugin:<pluginId>:<declaredId>`,
`12-provider-config-schema.md` and ADR 0259), and this section does not change
them.

While the gateway is on, the row cannot be deleted from the UI; the supported
"off" state is disabling it, which also stops the gateway. A row the
application recreates on the next launch is worse than a row the user cannot
remove.

### 8b.4 Endpoints

- Base URL: `http://127.0.0.1:<port>/workbuddy/v1`, derived from the port
  setting. The vendor path segment is part of the route, which is exactly the
  value a user had to guess before this decision (ADR 0397).
- `GET /healthz` is the readiness probe.
- `GET {base}/models` is the model list. It is the provider's own answer:
  nothing in the application narrows or extends it into a closed allowlist.
- `GET /{product}/v1/credits` exists only for a descriptor that carries
  `creditsPath`.

**The stored credential is decrypted by the vendor's own app.** WorkBuddy keeps
its token as an encrypted envelope that only the desktop app's Electron can open
(its `electron_browser_workbuddy_storage` binding), so the gateway needs that
binary on disk to sign a request. The bridge looks in
`%LOCALAPPDATA%\Programs\WorkBuddy` and in the Windows uninstall records only, so
an install kept anywhere else reads as "no signed-in account" and every turn
fails `not_signed_in` while the token is still valid and unexpired.

Main therefore resolves that binary itself, in this order: an explicit
`WORKBUDDY_ELECTRON_BIN`, the profile and program roots
(`%LOCALAPPDATA%\Programs`, `%PROGRAMFILES%`, `%ProgramW6432%`,
`%ProgramFiles(x86)%`), each fixed drive's `Program Files`, `Program Files (x86)`
and `Apps` folders, then the uninstall records. The drive sweep comes before the
registry walk on purpose: `reg.exe query /s` over three uninstall roots costs
seconds, and a gateway start must not. The resolved path is handed to the gateway
child as `WORKBUDDY_ELECTRON_BIN`, which the bridge honours before any discovery
of its own. A configured value is never replaced.

A missing app is reported, not fatal: the gateway still starts and serves the
catalog, and only the credential read is refused, so the log names the cause
instead of leaving an unexplained 401.

### 8b.5 Credit read

The credits route reads the two billing endpoints the plugin's core already
read: an enterprise account in the CN region answers with a single cycle quota
(`/v2/billing/meter/get-enterprise-user-usage`); every other account answers
with a package list (`/v2/billing/meter/get-user-resource`). A response whose
quota or usage field is not recognised is an error. It is never folded to `0`:
a plausible wrong number is how an empty package list stayed invisible for a
whole release (the bridge's issue #31), and a hidden upstream bug is worse than
a visible failure.

Main exposes `pi-desktop/in-app-providers/credits` with `{ id, refresh? }`. The
answer is cached for 30 s and the upstream read times out at 10 s; a failure
returns `{ ok: false, reason }` so the UI can show a state instead of a number.

**A balance being spent is polled.** While the model selected for the session
(or for the composer draft) is served by an in-app provider, the renderer
re-reads the balance every 5 s with `refresh`, bypassing the cache — a gateway in
use is also consuming credit, so a number read up to 30 s ago is a wrong answer.
Polling stops as soon as the selection moves to a provider without an in-app
gateway, and a read already in flight is shared rather than duplicated. A
balance nobody is spending keeps the plain 30 s cache. The startup refresh drops
every cached balance too, because a balance belongs to the gateway process that
produced it.

**Visibility is one rule: metered and positive → show, otherwise hide.** No
indicator appears — no dash, no `0`, no reserved space — when the descriptor has
no `creditsPath`, when the account is unlimited, or when the remaining total is
`0`. The indicator is a button in the composer status bar beside the model chip;
it opens a popover with the total, one row per package (name, remaining, size)
when more than one package is reported, a relative "updated N minutes ago" line,
a manual refresh that invalidates the shared cache, and a close affordance. The
model picker's group header for that provider shows the same total. The
provider's settings card reuses the same strings and states. There is no spend
history and no currency conversion — the number is what the billing endpoint
reported.

Because the chip hides itself, the reasons live where a person can look for them:
the settings card shows a state line — no remaining credit, unlimited, sign in
to the client app again, or credits could not be read — and a request the
upstream refuses for credit reports the insufficient-credit error on that turn.

### 8b.6 Failure behaviour

| Condition | What the user sees |
| --- | --- |
| gateway never became ready | provider disabled with a visible reason; it is not offered as a model source |
| gateway stopped after readiness | same, on the next read; the model list is never silently emptied |
| a request refused for credit (402 / hard credit) | the turn's own error, with insufficient-credit copy |
| credit read failed | an error state in the settings card and in the popover — never a number |
| provider has no credit surface | nothing; the indicator is absent, not empty-styled |
| WorkBuddy's desktop app is not on disk | the gateway still starts and lists models; the turn reports `not_signed_in`, and a warning names `WORKBUDDY_ELECTRON_BIN` |

### 8b.7 Settings keys

| Key | Default | Meaning |
| --- | --- | --- |
| `inAppProvider.workbuddy.enabled` | `true` | start the gateway and keep the provider row |
| `inAppProvider.workbuddy.port` | `18765` | loopback port the gateway prefers; a port another process already owns (the bundled plugin's own bridge, typically) moves the gateway to the next free one, rewrites the row to that port and stores it back here, so the next boot asks for it first |

### 8b.8 The settings card is the only visible half

The provider row an in-app gateway creates is an ordinary `openai_compatible`
row, which is why the Models settings page carries a card of its own above the
service list: the row cannot show whether the gateway is running, where it
listens, how many models it published, or why a switched-on gateway is down.

One row per descriptor: the provider's label, a running/stopped badge, the
listening port with the published model count, the reason when a switched-on
gateway failed, and the switch. The switch writes
`inAppProvider.<id>.enabled` through `settings.set` and then stops or starts the
gateway in place, answering with the new status list — so the card never has to
guess what happened, and turning it off keeps it off on the next launch. The
card renders nothing when the registry is empty, which is what an older runtime
without in-app providers reports.

### 8b.9 The plugin is retired from the bundle

`community.workbuddy-connect` is retired into the app: it is listed in
`scripts/bundled-plugins-excluded.json`, so the bundling step neither ships it nor
keeps an expanded copy. Two gateways for one account is the failure this avoids —
the plugin's bridge binds the loopback port first and the app's provider row is
then left pointing at a gateway whose loopback key it does not hold. A machine
that already installed the plugin keeps it until the next launch reconciles the
registry against the bundled set (ADR 0105 / ADR 0241); the in-app gateway does
not depend on it, and a start that hits `EADDRINUSE` moves to the next free port.

## 9. Model catalog service

```ts
interface ModelCatalogService {
  listProviders(): Promise<ProviderDescriptor[]>
  listModels(filter?: ModelQuery): Promise<ModelDescriptor[]>
  refreshCatalog(options?: { providerId?: string }): Promise<RefreshResult>
  resolveModel(ref: SelectedModelRef): Promise<ResolvedModel>
  upsertUserModel(model: UserModelConfig): Promise<void>
}
```

### ModelDescriptor

```ts
type ModelDescriptor = {
  providerId: string
  vendorKey: string
  modelId: string
  displayName: string
  source: "bundled" | "discovered" | "user"
  catalogSource?: "models.dev"
  capabilities: Array<"text" | "tools" | "vision" | "reasoning" | "json">
  contextWindow?: number
  maxOutputTokens?: number
  deprecated?: boolean
  tags?: string[]
  supportedThinkingLevels?: ThinkingLevel[]
}
```

## 10. UI requirements

### Settings → Agent → Providers
- add built-in vendor quickly
- add OpenAI-compatible endpoint
- add custom provider
- edit base URL/headers
- set/replace/delete key
- set optional custom headers in Advanced (empty keeps adapter defaults);
  copy the same normalized JSON used for persistence
- sign in to / out of a vendor account, and see which account a row uses
- edit a vendor account's non-secret label, custom headers, and default model
- enable/disable provider
- test connection
- select multiple models and edit each binding's context window, output limit,
  and enabled thinking levels; catalog metadata supplies the initial values for
  both API providers and signed-in vendor accounts. The picker always exposes
  the seven canonical levels: published levels seed known models, while any
  explicit selection is retained for a proxy or newly released model. Both
  surfaces present this through the same picker, so a vendor account editor
  offers the same per-binding editing as an API provider editor
- keep model cards compact by default, expand metadata/configuration on demand,
  and keep dialog actions outside the independently scrollable content
- do not expose raw catalog compatibility internals or provider secrets
- Settings → Models → Providers can scan and copy provider/model rows from
  Claude Code, Codex, OpenCode, Pi, and CC Switch. The Pi scan also reads
  `auth.json` API keys and Pi's cached `models-store.json` catalog, so
  providers connected through `pi /login` are listed even when `models.json`
  has no block for them. The inline scan is explicit. Stored API keys are
  copied into the host secret store; OAuth/subscription grants are not. An
  equivalent provider (normalized URL + API style + same credential) is
  skipped on re-import. Different credentials at one endpoint remain
  independent providers. No protocol or schema version bump
  (D342 / ADR 0179 / ADR 0188 / D645).

### Model selector
- search all models across enabled providers
- group by provider/vendor
- show capability badges (tools/vision/reasoning)
- allow “refresh models”
- allow custom model id entry

### Empty/error states
- no provider configured
- key missing
- model not found
- provider unauthorized
- catalog refresh failed (still allow manual model id)

## 11. Runtime resolution algorithm

When starting a turn with `(providerId, modelId)`:

1. Load the Host provider row; fail for a missing or disabled explicit account.
2. Resolve credentials only for that account. OAuth refresh remains per request.
3. Resolve the typed chat model from the account Pi collection, with conservative
   generic fallback for explicitly configured unknown compatible IDs.
4. Apply the central effective binding projection and clamp thinking with Pi's
   public capability helper. Preserve native costs and unknown-price provenance.
5. Build the transport with the actual vendor/model identity and the configured
   endpoint. Anthropic roots normalize a trailing `/v1` because its adapter
   appends `/v1/messages`. Delegates use the same account/binding resolution.
6. Stream with cancellation and separate answer/thinking events. Attribute usage
   to each physical request operation, including retries, and translate errors
   to shared AppError codes. Replay aggregation deduplicates operation IDs.

An unavailable saved account never silently falls back to the default account.

## 12. Compatibility tiers

| tier | meaning |
|---|---|
| full | tools + streaming + vision verified/expected |
| standard | chat streaming expected |
| limited | best-effort via compatible gateway |
| unknown | user custom, no guarantees |

UI may show tier hints, but must not hard-block unknown models by default.

## 13. Refresh & update policy

1. Use the bundled models.dev snapshot at startup without network or ambient
   credentials.
2. Settings may explicitly refresh models.dev metadata in memory.
3. Provider endpoint discovery preserves configured IDs and Host caches; OAuth
   live discovery publishes account entitlements through the same Models owner.
4. Failed refresh retains available metadata and configured bindings.
5. Release catalog changes arrive through the reviewed models.dev snapshot;
   pi-ai version pins continue to control transport and OAuth behavior.

## 14. Local / offline model support

Supported via OpenAI-compatible local servers:

- Ollama (native if pi supports it, otherwise OpenAI-compatible proxy)
- LM Studio
- vLLM / TGI / LocalAI / LiteLLM proxies
- other local gateways

Requirements:

- custom base URL
- auth may be `none`
- manual model id entry always available
- catalog refresh may use `/v1/models` when available; otherwise user-defined models

## 15. Failure taxonomy (provider domain)

Canonical codes live in [08-error-codes](08-error-codes.md); reserved detail
codes map to a canonical parent until emitted (§3.7 there).

| code | status | meaning | user-facing guidance |
|---|---|---|---|
| `PROVIDER_UNAUTHORIZED` | live | invalid/expired key or denied auth | re-enter secret / check account |
| `PROVIDER_RATE_LIMITED` | live | 429 / quota | retry later / switch model |
| `PROVIDER_SECRET_MISSING` | live | enabled provider without secret | complete setup |
| `MODEL_NOT_CONFIGURED` | live | no selected model or provider rejects selected model with 404 | select or configure an available model |
| `PROVIDER_ERROR` | live | other upstream provider failure | retry / inspect details |
| `NETWORK_ERROR` | live | provider endpoint cannot be reached | check network and base URL |
| `STREAM_FAILED` | live | stream dropped mid-turn | retry turn |
| `PROVIDER_BASE_URL_INVALID` | reserved → `PROVIDER_ERROR` | malformed or unreachable base URL | fix endpoint |
| `PROVIDER_PROTOCOL_MISMATCH` | reserved → `PROVIDER_ERROR` | wrong protocol for endpoint | switch protocol profile |
| `PROVIDER_MODEL_NOT_FOUND` | reserved → `MODEL_NOT_CONFIGURED` | model id unknown for provider | refresh catalog or custom id |
| `PROVIDER_TIMEOUT` | reserved → `TIMEOUT` | network or server timeout | retry / check network |
| `PROVIDER_UNSUPPORTED_CAPABILITY` | reserved → `PROVIDER_ERROR` | tools/vision/reasoning unsupported | switch model or disable feature |
| `PROVIDER_DISABLED` | reserved → `MODEL_NOT_CONFIGURED` | provider exists but disabled | enable provider |

## 16. OpenAI-compatible first-class path

Any vendor can be onboarded without a native SDK if it exposes OpenAI-compatible APIs.

Required fields:
- `baseUrl`
- auth (`api_key` / `bearer` / `none` / custom headers)
- model id (catalog or free-form)

Optional:
- `apiStyle` (`chat_completions` | `opencode_go` | `responses` | `auto`)
- compatibility flags
- `headers` (optional outbound HTTP headers; empty keeps adapter defaults)

For the OpenAI Chat Completions adapter, system instructions use the
standard `system` role by default. This keeps arbitrary compatible gateways
interoperable because some upstream routes reject the newer `developer` role,
including reasoning-model routes. A resolved model record may explicitly set
`compat.supportsDeveloperRole: true` when its endpoint is known to accept that
role; this override is model-scoped and does not change other providers.

A catalog entry may additionally pin a model-level wire API (for example,
`api: "openai-responses"`). A custom endpoint uses its saved provider-wide
`apiStyle` first because that field records the format the user selected for
that gateway; published model metadata cannot silently retarget it. Other
provider rows may use a model-level pin when its protocol family is compatible,
so responses-only models under an `opencode_go` provider use the Responses
adapter instead of Chat Completions. Foreign catalog wire APIs (such as
`google-generative-ai` or `anthropic-messages` matched on an OpenAI-compatible
relay) do not replace the provider's configured wire style (issue #1310).
Without a model-level pin the provider-wide style applies.

The built-in OpenCode Go row is a documented exception for catalog entries that
publish a distinct Anthropic Messages route. For a models.dev Claude entry whose
`api` is `anthropic_messages` and whose `baseUrl` is the OpenCode Anthropic root,
agent-runtime uses that catalog API/base URL pair and reaches `/v1/messages`.
This exception is limited to the named OpenCode Go preset; custom endpoints and
foreign relay matches continue to use their saved provider API and base URL.

This is the **universal escape hatch** guaranteeing market coverage beyond native integrations.

### 16.1 Responses stream termination (pi-ai patch)

The OpenAI Responses adapter treats `response.completed` and
`response.incomplete` as the end of the stream, so a reverse proxy that keeps
the TCP connection open cannot hold the turn after the final event. Pi-ai
1.0.0 includes this upstream fix. The 1.0.0 hosted-search patch does not need to
reapply the old 0.99.1 terminal-event hunk.

## 17. Multi-provider product rules

1. Multiple providers of the same `vendorKey` are allowed and independent (for
   example, two OpenRouter accounts); each row has its own OAuth secret scope.
2. Provider `name` is user-editable and unique for API/custom services. OAuth
   rows may share the vendor display name; their stable identity is `providerId`
   and their non-secret account label is presentation metadata.
3. Default app model is a `(providerId, modelId)` pair, not modelId alone.
4. Session stores its own `(providerId, modelId)` binding.
5. Deleting a provider blocks new turns that reference it; historical sessions keep the ids for audit/display.
6. Export settings never includes raw secrets.
7. Import settings can recreate provider shells and prompt for secrets.
8. Reasoning capability is model-specific unless the provider has an explicit
   compatibility override; provider defaults must not override a session's
   selected model during turn resolution.

## 17a. Smart mode (model pair)

A session may run on a pair instead of one model: `main` plans, judges and
answers; `sub` takes mechanical turns and delegated work. ADR 0405.

- **Selection.** The pair is app-wide settings (`smartModeMainProviderId/ModelId`,
  `smartModeSubProviderId/ModelId`, `smartModeTurnRouting`, `smartModeDelegateToSub`).
  The composer's `Smart mode` entry exists only when both halves are configured,
  and writes a snapshot into `sessions.smart_mode_json`. Picking a plain model
  clears it. A snapshot is a concrete binding, not a copy of the settings: saving
  the pair or the routing switch propagates to every session that runs on a pair
  (`sessions.syncSmartPair`), so an edit applies to the next turn of a conversation
  that is already open. Before that, an edit reached only newly created sessions
  while the settings page showed the new pair — reported as "my change was
  ignored".
- **Repair at launch.** That sync runs when the settings *change*, so a pair edited
  while a build without it was running stayed frozen in older sessions, and their
  delegated work kept running on the old cheap model while the settings page showed
  the new one. A launch therefore reconciles the session's snapshot against the
  settings before it reads a binding: **the settings pair is what runs**, the fresh
  pair is adopted for that turn, and when it differs it is written back through
  `sessions.syncSmartPair`. A pair whose halves cannot serve is adopted anyway, and
  the log names the unservable half at warn: a turn that fails with the provider's
  own error is honest, while silently running a model the user did not choose is the
  defect this removes. A snapshot that already matches is returned by identity, so
  the steady state matches nothing and writes nothing.
- **Routing.** `decideTurnTier` is deterministic and adds no request. The default
  is sub-first: the strong half is paid for a prompt that asks for judgement
  (`HEAVY_INTENT`), for a job too large to be a quick exchange
  (`mainPromptChars`, default 1800), for attachments (vision), for a staged
  plan/goal run, or for the turn after an escalation (`stickyMain`). The first
  turn, code markers and file paths, tool verbs, and tool follow-ups all start on
  `sub`, because a small model that stalls escalates inside the turn; the target
  split is roughly one strong turn in five. `simplePromptChars` keeps its own
  meaning (above it a turn is never a *simple* turn) but no longer sends the turn
  to the strong half by itself.
- **Orchestration.** A turn routed to `main` is the orchestrating half, and the
  kernel says so: `sidecar` reads `smartTurn.tier` and adds the
  `smart_orchestrator` prompt section (`crates/agent-core/src/prompt/smart.rs`).
  It instructs the strong model to state the goal, decompose the work into
  verifiable steps, hand every mechanical step to `sub` through `Task` (no
  `model` argument), check each result against its step's goal, and correct or
  take over a stalled step instead of re-sending the same instruction. The
  section is last in the prompt, like tool activation, so a tier change cannot
  invalidate the cached prefix of the sections before it.
- **The split is enforced.** `sidecar` sets `TurnConfig::delegate_mechanical`
  when the launch carries `smartTurn.tier == "main"` and a non-empty
  `delegationDefaultModel`. On such a turn, until a `Task`/`TaskWait` has returned
  a report, every tool outside `ORCHESTRATOR_TOOLS` (the `Task*` verbs,
  `TodoWrite`, `ToolSearch`, `Skill`, `memory`, `asktool`) is refused with a tool
  error that names the fix and the worker is left to do the work. A failed
  delegation does not open the tools, a refusal is not a tool-error streak, and
  the prompt section alone was measured to lose: 87 direct tool calls and no
  delegation across three `main` turns.
- **Delegation.** The pair's `sub` binding enters the delegation catalog without
  the model's own `availableForSubagents` opt-in, and `delegationDefaultModel`
  makes `Task` without `model` run on it. An explicit `Task.model` still wins and
  keys outside the catalog are still refused.
- **The worker half is a delegation key.** Whenever a turn is routed to `main`
  and `delegateToSub` is on, the pair's `sub` binding is registered in the
  delegation catalog and named as `delegationDefaultModel`. That parameter is what
  opens the orchestrating half's delegation gate: with it, the strong half is
  offered planning and delegation tools only, and a `Task` that names no model runs
  on the pair's worker. Without it the strong half keeps `Bash`, `Read` and `Edit`,
  performs every step itself and the pair degrades into "one turn, one model" — the
  turn still looks supervised because it is routed correctly, it just never
  delegates. The binding is resolved from the pair the user already chose, not from
  the subagent catalog alone: a provider row that discovers its models at runtime
  never enumerates the worker half, and that silent miss is exactly how the gate
  stayed shut. A binding that cannot be resolved is logged with its reason.
- **A reply carries the model that produced it.** The turn row records the binding
  the turn ran on, and an assistant message that names no model of its own inherits
  it (`meta.modelId` / `meta.providerId`). The transcript then shows which half
  answered each turn — including after a reload — instead of labelling every row
  with the session's binding, which made worker-half turns read as strong-half work.
- **Sub availability.** The cheap half must be enabled, reachable (`baseUrl`),
  listed on its provider and able to sign a request. Otherwise the turn stays on
  `main` and the decision records `downgradedFrom: "sub"`.
- **Routing and delegation are both on by default.** `turnRouting` defaults to
  `on` together with `delegateToSub`: a plain conversational turn is served by
  `sub` end to end, and a turn that needs work stays on `main`, which owns it and
  dispatches the execution through `Task` (`delegationDefaultModel`). These hand a
  turn back to `main`:
  * a prompt that follows a turn of `WORK_TURN_STEPS` (40) tool calls or more
    (`work-followup`) — the only signal that survives a three-word prompt;
  * a prompt that says "continue" after a turn that did any work at all
    (`continuation-main`) — "继续会话id=…" is twenty characters and can stand for
    hundreds of calls;
  * a turn that trips a brake mid-flight (below).
  Routing was default-off while a cheap turn could end on "Let me read the file:"
  with nothing escalating; the kernel now sends such a turn back to take the step
  in the same turn (`NARRATION_NUDGE`, §5e.3 of the agent runtime), which is what
  makes a whole turn safe to hand to the cheap half.
  **Opting out is picking one model.** Naming a single model in the composer
  stores the session's explicit opt-out marker (`{"enabled": false}`) instead of
  clearing the snapshot, so "never configured" and "the user switched away" stay
  distinguishable. A session with no snapshot at all — nobody has chosen anything
  for it — adopts the settings pair on its next turn, and a launch re-applies the
  settings pair to a session that already carries one; the opt-out marker is left
  alone by both. The supervised turn's prompt carries the `smart_orchestrator`
  section: state the goal, decompose into checkable steps, hand the mechanical
  ones to the cheap half, verify each report before the next step, take a step
  over when it stalls, and never end a turn by announcing the next step.

- **Brakes.** A `sub` turn hands the rest of itself to `main` on any of: three
  consecutive tool failures (`tool-errors`), twelve failures in total
  (`tool-errors-total`), 80 model steps (`steps`), or the configured share of the
  step budget (`budget`). The consecutive count alone was not enough: a live turn
  recorded 135 failures with successes in between and never escalated, and another
  spent 758 steps without handing over. The reasons are distinct in the log so
  "stuck" and "long" stay tellable apart. Every armed turn also logs its counters —
  including the failures the machine caused — when it ends, because a brake that
  never fired and a brake that was never armed look identical from the outside.
- **What counts as a failure.** Only a failure the model is answerable for counts
  toward the brakes: a call it wrote wrong, an anchor that does not exist, a path
  that is not there. A child the tool timeout killed
  (`[timed out, the child was killed]`) or a host call that went unanswered is the
  machine giving up, and it neither adds to the streak nor clears it. Measured over
  eight days of real use, 75 of 92 hand-overs came from the consecutive brake, and
  41% of 311 failures in one morning were killed children — two long commands in a
  row were handing a working turn to the paid half, and the sticky rule then kept
  the next turn there too. The cheap half's own tool-error rate (10.6%) was lower
  than the strong half's (14.4%), so "it failed twice" was never evidence about the
  model at all.
- **Threshold migrations.** A session snapshots its policy; a snapshot that still
  equals the previous default set is read as untouched and carried forward to the
  current defaults, while one that carries any other value is a decision and is left
  alone. Templates are never migrated — a saved template is visible and editable, so
  its numbers are the user's even when they match an old default.
- **In-turn escalation.** With routing on, a `sub` turn hands the rest of itself
  to `main` when it is stuck: `afterToolErrors` consecutive tool failures, or
  `afterBudgetUsed` of the step budget spent when the launch named a ceiling
  (`stepBudget`; none is named by default — §5 of `02-agent-runtime.md`). The launch carries the strong
  half's provider spec, so the kernel continues with the same transcript and one
  re-send — no completed tool is replayed, and the hand-over happens at most
  once per turn. Both halves resolve through the same catalog loop; only the
  cheap one becomes a `Task` key.
- **Accounting.** `turns.provider_id/model_id` records the model a turn started
  on, so the saving is measurable per turn without new storage. A hand-over is
  logged with both models and the reason.

## 18. Validation rules

- `name` required
- `vendorKey` required
- `protocol` required
- `baseUrl` required for openai_compatible/custom when endpoint not implicit
- secret required when `authKind` needs key
- headers must not contain raw api keys (use secret store)
- model id non-empty

## 19. Acceptance criteria

- [ ] Add OpenAI / Anthropic / Google / OpenAI-Compatible providers from UI
- [ ] Add arbitrary OpenAI-compatible custom provider with base URL + key
- [ ] Select models via catalog search across providers
- [ ] Free-form model id accepted when catalog misses it
- [ ] Catalog refresh populates models for at least one native and one compatible provider, without destroying existing providers
- [ ] Connection test returns structured success/failure without secret leakage
- [ ] Two accounts from the same vendor can be signed into from Settings, used
      independently for turns, and removed one at a time; the sidecar never
      receives either refresh token
- [ ] Session can switch model between turns
- [ ] Known reasoning levels seed a binding, while all seven canonical levels
      remain explicitly selectable and the selected level reaches pi;
      bindings with no non-`off` level resolve to `off`
- [ ] Missing key/model blocks run with stable, actionable error codes
- [ ] At least one local provider path (Ollama or LM Studio style) documented and testable
- [ ] No product hard-limit like “only 3 vendors / 10 models”

## 20. Non-goals (MVP)

- Building our own full provider SDK ecosystem
- Guaranteeing identical tool/vision quality across all vendors
- Marketplace of providers (not needed; config is local)
- Full multi-modal attachment studio beyond model capability flags
- Automatic paid-plan discovery for every vendor portal
- Proprietary non-HTTP SDKs without pi-ai support
- Cloud-synced provider profiles

### Search setup guidance

The search checkbox uses the same request-only transport resolver as the
runtime. An opted-in official DeepSeek, xAI or legacy OpenAI Chat Completions
model can use its published search interface without another service entry or
changes to stored connection settings. Other models and search-off requests
keep their configured transport. Search is off by default. Known routes match
exact origins and paths, never display names or model substrings.
The resolved adapter remains authoritative for search extraction and replay.
Unknown connection formats are described as not integrated by this app rather
than unsupported by the vendor. See the provider configuration specification.

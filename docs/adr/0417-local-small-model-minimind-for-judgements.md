# ADR 0417: Local small model for high-frequency narrow judgements

- Status: Accepted
- Date: 2026-11-30
- Amended: 2026-12-03 — P0 shipped with `qwen3-1.7b` (`Qwen3-1.7B-Q4_K_M.gguf`)
  through in-process llama.cpp FFI (`crates/llama-sys`). No external Ollama daemon
  is required; the Ollama results below are historical candidate screening only.
  Real `superagent.pump` E2E produced an accepted dispatch decision with no rule
  fallback; the first request includes model load and graph setup (~37.8 s here).

## Context

Several hot-path decisions in the agent core are short, low-stakes, structured
judgements that currently ride on the session's large model provider:

| Site | File | Cost |
|---|---|---|
| Super Agent router (event → worker dispatch) | `crates/agent-core/src/super_agent/router.rs`, `runtime.rs:66-99` (`TurnRouter`) | one LLM call per inbound event batch |
| Approval reviewer (tool call allow/deny) | `crates/agent-core/src/reviewer.rs`, `review_judge.rs` | one LLM call per gated tool call |
| ExecPolicy semantic grading | `crates/agent-core/src/exec_policy.rs` | pure rules today, but its own comment says rules are "blind" on the interesting cases |
| Memory re-rank / semantic de-dup | `crates/host-core/src/memory.rs:546` (FTS5 bm25), `skill_overlap.rs` (regex + freq) | keyword-only today |
| Context compaction | `crates/agent-core/src/compaction.rs:378` | **NOT a candidate** — input reaches thousands of tokens; keep on the large model |

These are the shape a small instruct model fits: short prompt in → structured
JSON out, low latency, offline, no per-call remote cost. The existing
`TurnRouter` / `ProviderJudge` already accept an independent `provider + model`
(`runtime.rs:149/153`, `TurnRouter::new(provider, model)`), so a local model is a
**config-level plug-in**, not a provider-abstraction change.

**MiniMind** (https://github.com/jingyaogong/minimind, Apache 2.0) is the
reference: `minimind-3` = 64M, Qwen3-style (8 layers, d_model 768, vocab 6400,
GQA 8q/4kv, RoPE, max_pos 32768). Weights ship on HuggingFace
(`jingyaogong/minimind-3`, transformers) and ModelScope; Ollama runs it directly
(`ollama run jingyaogong/minimind-3`). Baseline capability is near-random on
general benchmarks (C-Eval 24.89, HellaSwag 28.28 — the authors themselves say
"for entertainment"); its value is as a **cheap narrow-task substrate to LoRA**,
not a general assistant.

## Decision

1. **Run the local model in-process via llama.cpp FFI, not as a sidecar
   daemon.** `LocalInferenceBackend`
   (`crates/agent-core/src/provider/local_inference.rs`) implements the existing
   `Provider` trait, backed by `crates/llama-sys` (a thin safe wrapper over
   llama.cpp's C ABI). The engine is a prebuilt DLL bundle fetched at build
   time by `scripts/fetch-llama-runtime.ps1` and staged into
   `apps/desktop/resources/llama/` via `extraResources`. Model weights
   (~1.1 GB) are fetched by `scripts/fetch-local-model.ps1` and staged into
   `apps/desktop/resources/models/`. Generation runs on a dedicated worker
   thread; the first request triggers model load (~3 s), subsequent requests
   are ~1.6 s for a 9-token routing decision with `/no_think`. A failed load
   degrades to the rule fallback without blocking the pipeline.
2. **Do not change the main-session model.** Only narrow, low-stakes judgements
   are routed to the small model, via the existing independent-provider seams
   (`TurnRouter`, `ProviderJudge`). The large model remains authoritative for
   generation, long-context, and complex reasoning. `LocalInferenceBackend` is
   just another `Arc<dyn Provider>`; `TurnRouter` / `ProviderJudge` stay
   unchanged.

3. **Model: a ~1.7–4B instruct model, NOT MiniMind-3 64M.** This ADR was written
   on the assumption that 64M would do the narrow router judgement. It does not.
   On the real router prompt (multi-trigger context in → strict
   `{"decisions":[...]}` JSON out, with a self-authored `dispatch` mission),
   MiniMind-3 64M emits incoherent English prose and no JSON — verified on this
   machine 2026-12-01 via `ollama create` from the bundled Q8 GGUF. The authors'
   own "for entertainment" / near-random-baseline warning applies: 64M cannot
   follow a strict JSON format or write a mission sentence, so the local layer
   would be silent-degraded to the rule fallback at best. P0 therefore ships
   `qwen3-1.7b` with `Qwen3-1.7B-Q4_K_M.gguf`; the `/no_think` soft switch and the
   `ThinkFilter` keep generation short and directly answerable. Larger instruct
   models such as `qwen3:4b` remain upgrade candidates but are not required for
   the shipped router. See the research note in § Rationale.

4. **Training is a LoRA adapter, not a re-pretrain.** Fine-tune on Pi-Workspace's
   own accumulated decision data (historical router dispatch/ignore decisions,
   approval allow/deny records, exec risk gradings). The LoRA delta merges into
   the base GGUF **offline** (or is applied at load time by llama.cpp); the
   shipped base GGUF is immutable. This is what makes a small model reliable on
   *our* patterns; a cold-start base model must not be trusted for ②/③ without
   a rules backstop.
5. **Rollout order** (each independently gated, each with a rule fallback):
   - **P0 — Super Agent router** (highest frequency, lowest blast radius,
     architecture already decoupled).
   - **P1 — Approval reviewer** (short yes/no, but higher stakes; keep
     `max_args_chars` truncation + deny-by-default on low confidence).
   - **P2 — ExecPolicy semantic supplement** (rules first, small model only on
     the cases rules flag as ambiguous).
   - **P3 — Memory re-rank / semantic de-dup** (FTS5 recall unchanged; add a
     small-model re-rank/de-dup layer on top).

## "Train while using" — the operating model

**Yes, this can run as a continuous loop, and the architecture already makes it
cheap.** The key enabler: LoRA produces a **small adapter delta** (~a few MB),
not a new 64M base. The base weights are immutable; only the adapter is swapped,
so hot-swap has no base-weight I/O.

```
   ┌────────────  using (in app) ────────────┐
   │ TurnRouter / ProviderJudge              │
   │   → LocalInferenceBackend (in-proc llama.cpp,
   │     Qwen3-1.7B + adapter-vN)                │
   │   → decision (JSON) ──► log every call  │
   └───────────────────────┬─────────────────┘
                           │  (passive trace, no model in the loop)
                    decision log (append-only, local)
                           │
                           ▼
        offline curator (nightly / idle):
          1. mine high-confidence decisions as labels
          2. human-correct a sample (optional)
          3. LoRA-train minimind-3 → adapter-vN+1 (3090 ~2h, ~¥3)
          4. offline eval vs held-out; regression-gate vs vN
                           │
                           ▼  (only if it wins)
        deploy adapter-vN+1  →  in-process backend hot-swap
                              (llama.cpp reload) → live at next router batch
```

Properties that make this safe to run continuously:

- **Base frozen, adapter swappable** — rollback = point the provider back at
  `adapter-vN`; no re-download, no binary change.
- **Rule fallback is always on.** Every small-model judgement is advisory over
  the existing deterministic rules (`RoutePolicy`, `ExecPolicy`). If the small
  model times out, is offline, or returns low-confidence, the rule path wins.
  A bad adapter can never do worse than the rules.
- **Offline eval gate before deploy.** The curator only promotes
  `adapter-vN+1` if it beats `adapter-vN` on a held-out slice. The loop cannot
  silently degrade itself.
- **No in-app training.** Training runs out-of-process (a script / separate
  machine / idle window), never inside the Electron/sidecar process. The app
  only ever *consumes* an adapter.

### Rationale for the model choice (research note, 2026-12-01)

**MiniMind-3 64M is not viable for the router — proven, not assumed.** On 2026-
12-01 the shipped Q8 GGUF was registered with a local Ollama 0.30.6
(`ollama create minimind-3`) and given the *actual* `ROUTER_SYSTEM_PROMPT` plus
one real trigger. Output: incoherent English prose about "bank return" and
"fresh in time", no JSON, no decision. A second, simpler prompt
("answer yes or no") produced `Answ answer question question…`. This matches
the authors' own "for entertainment" / near-random-baseline warning — 64M is
below the floor for strict-JSON instruction following. **Lesson: the
capability floor is set by the task (strict JSON + authored mission prose), not
by "small".**

**What the router actually requires** (from `super_agent/router.rs`): read N
trigger summaries + running-worker list, emit `{"decisions":[{triggerIds,
action, worker{name,mission}, reason}]}` where `dispatch` requires a self-
written mission sentence. That is semantic understanding + constrained JSON +
short coherent generation → needs a real **instruct** model.

**Candidates (historical Ollama screening tags, Q4_K_M unless noted):**

| model | params | ~size | notes |
|---|---|---|---|
| `qwen3:0.6b` | 0.6B | 0.5 GB | too close to MiniMind; JSON unreliable |
| **`qwen3:1.7b`** | 1.7B | 1.2 GB | **shipped P0 default**; `/no_think` needed |
| `gemma3:4b-it` / `gemma3:e4b` | 4B | 3.3 GB | strong structured output, small file |
| `phi4-mini:3.8b` | 3.8B | 2.5 GB | function-calling tuned, small |
| `qwen3:4b` | 4B | 2.6 GB | upgrade candidate; not needed for shipped P0 |
| `llama3.1:8b` | 8B | 4.9 GB | overkill for routing, high latency |

**Shipped choice: `qwen3-1.7b`.** It is the smallest model that followed the
real router prompt and authored a dispatch mission during candidate screening;
P0 uses its Q4_K_M GGUF through llama.cpp FFI, with the model name and weight
path defaulted in `LocalInferenceBackend`. `qwen3:4b` remains an upgrade
candidate for higher judgement quality at roughly double the bundle size. All
Qwen3 sizes are hybrid thinking/non-thinking; the router uses `/no_think` plus
`ThinkFilter` so it answers directly without leaking trace text into the
decision.

**Historical candidate screening on this host (Ollama 0.30.6, RTX A4000), same
real router prompt (`ROUTER_SYSTEM_PROMPT` + one trigger, `num_predict` 200–300,
temp 0). This table is not the shipped transport:**

| Model | `think` | Output | Latency |
|---|---|---|---|
| `minimind-3` 64M (Q8, bundled) | n/a | incoherent prose, **no JSON** | — |
| `qwen3:1.7b` (Q4_K_M) | default | correct JSON, correct `passthrough` | 25.7 s (incl. cold load) |
| `qwen3:1.7b` (Q4_K_M) | `false` | correct JSON, `dispatch` + mission | **2.5 s** |

This validated the model capability floor, not a runtime requirement: Ollama
was only the screening harness. The shipped in-process FFI path uses the same
GGUF and suppresses thinking locally. The 25.7 s first-call in this historical
table includes cold model load; the shipped path's first `superagent.pump` call
also pays load and graph setup (~37.8 s measured end-to-end).


## Consequences

### Positive
- High-frequency judgements (per-event routing, per-tool-call approval) go
  offline and cost ~0 remote tokens. Measured: `qwen3:1.7b` with `think:false`
  answers the router prompt in ~2.5 s warm (first call includes cold model load).
- A real instruct model (≥1.7B) follows the strict router JSON and authors
  mission sentences; the 64M substrate in this ADR's original plan does not.
  A later LoRA on *our own* decision data can narrow further and improve as the
  app accrues decisions.
- No external inference daemon: the llama.cpp runtime is fetched by
  `scripts/fetch-llama-runtime.ps1` at build time and shipped as an
  `extraResource`; `crates/llama-sys` resolves the exported C ABI from those
  DLLs in-process and degrades to the rule fallback when they are absent.
  `scripts/check-llama-runtime.mjs` fails packaging early rather than shipping
  an incomplete bundle.
- Safe by construction: rule fallback + (later) offline eval gate.

### Negative / tradeoffs
- A cold-start base model (no LoRA) is near-random on general knowledge; ②③
  must keep their rule backstop until a tuned adapter exists.
- It is still a *small* model — never assign compaction or long-context work
  to it (even though Qwen3 carries a 32k context window).
- The local model is a **prerequisite dependency**: `scripts/fetch-local-model.ps1`
  (weights) and `scripts/fetch-llama-runtime.ps1` (runtime DLLs) must have run
  before packaging. Mitigation is the rule fallback — when either is absent,
  `has_backend()` is false and `RoutePolicy::classify` handles routing alone,
  so nothing breaks.
- Bundle does **not** grow with the model in the binary: the GGUF and the
  llama.cpp runtime DLLs are fetched at build time and shipped as
  `extraResource`s (~1.3 GB for the Q4_K_M weights, ~44 MB for the runtime);
  no weights or DLLs are committed.
- The in-process llama.cpp backend is **built**: `crates/llama-sys` loads the
  fetched DLLs at start-up, a single worker thread owns runtime + model +
  context, and `/no_think` in the system prompt keeps routing decisions short.
  The first real pump pays model load and graph setup (~37.8 s measured);
  later calls reuse the loaded engine. A failed load degrades to the rule
  fallback; the main model is never blocked.

## Alternatives considered

1. **Keep everything on the large model.**
   - Rejected: every inbound event + gated tool call pays a remote round-trip
     for a 3-way / yes-no decision; latency + cost for no capability gain.
2. **Vendor an inference engine in-tree (llama.cpp / ONNX Runtime via FFI).**
   - **Accepted** (was "Rejected for now"): a `LocalInferenceBackend` inside the
     Rust sidecar (`nubo-proto.exe`) via `llama.cpp.rs` / `candle` + Q4 GGUF
     weights in `resources/models/`. No external process; offline; the
     "Ollama must be running" failure surface disappears. ONNX Runtime is
     deliberately **not** chosen — llama.cpp has the more mature Qwen-style GGUF
     + LoRA path. Ollama / LM Studio remain optional user-supplied backends for
     screening and for users who already run them; neither is a runtime dependency.
3. **Bake a larger local model (e.g. 4B) for the judgements.**
   - Not chosen for P0: roughly double the bundle weight, RAM and latency for a
     task `qwen3-1.7b` already passes. Revisit if judgement quality on the real
     router prompt proves insufficient; the shipped GGUF path makes it a swap.
4. **Embedding/vector model for memory recall instead of FTS5.**
   - Out of scope here: a separate concern (semantic search vs. the judgement
     model).

## The driver: what actually triggers a decision

The kernel owns the whole decision (`superagent.pump`: router prompt, local
model, rule fallback, worker dispatch). What it never had is the thing that
puts work in front of it — a trigger. Until 2026-12-01 no TypeScript code called
`superagent.configure`, `superagent.trigger` or `superagent.pump` at all, so the
router was reachable over RPC and inert in the product.

P0 therefore needs an **event source**, and the source is a product decision
rather than an implementation detail:

- **Chosen: the main session's own `turn_end`.** It is the one signal the app
  already produces on every completed turn, it costs no new transport, and it
  exercises the full path (trigger → router prompt → local model → decision log)
  on data we actually have. `apps/desktop/electron/main/super-agent-bridge.ts`
  turns each `turn_end` into a `SourceKind::Chat` trigger and drives one pump,
  so the loop is event-driven: no trigger, no model call, no idle cost.
- **Deferred: real CI / PR / mail adapters.** These are the semantically correct
  sources for a background supervisor, but no such event reaches this app yet.
  Building an adapter before the loop is proven would be inventing a transport
  first and testing it second.
- **Rejected: a periodic pump on a timer.** It would make the router busy on
  every interval regardless of whether anything happened, and it hides the
  absence of an event source instead of surfacing it.

The trigger text is deliberately terse (`session=… turn=… event=turn_end fp=…`):
the router prompt carries a 6k-token cap and a small model's context, so the
bridge summarises rather than forwards. The `fp` field is a short hash of
`(sessionId, turnId, ts)` so two turns stay distinguishable in the decision log.

The bridge is constructed before the sidecar exists, observes the event stream
immediately, and stays a no-op until `afterSidecarReady` configures the router
session — which also re-runs after a sidecar restart.

## Open questions (unverified, not by assumption)

The packaging and lookup path is settled and tested; the network path is
not. What follows is what a reader should not assume works because the code
around it compiles.

1. **The download itself has never completed.** Both the script and the
   in-app downloader are exercised only against a stubbed or absent network.
   Every endpoint probe from the development host timed out in the HTTP
   response phase while DNS and TCP 443 resolved, so neither implementation
   has fetched a byte of the real 1.28 GB weight. Whether the repository
   layout, the lowercase remote filename, or the redirect behaviour still
   match is therefore unproven. Verify on a host that reaches the origin
   before treating the in-app download as shipped behaviour.

2. **A partial write that survives a crash has not been observed.** The
   downloader writes `.part` and renames on completion, and the status check
   compares size against the expected weight with a margin. Both are
   reasoned, neither has been seen under a real interruption.

3. **The size margin has not been calibrated against a second
   quantisation.** The ±5% window exists so a different quantisation of the
   same model still counts as installed, but no such file has been measured.

4. **A first-run download has not been witnessed end to end through the
   UI.** The IPC chain, preload surface and channel names are verified
   statically and typecheck clean; no run has shown the section move from
   not-installed through progress to ready.

## Follow-up specs

- `docs/spec/03-runtime/11-provider-model-system.md` — document the
  "independent provider/model per judgement seam" contract.
- `docs/spec/03-runtime/12-provider-config-schema.md` — add the local
  small-model provider preset + adapter selection field.
- `docs/spec/03-runtime/13-model-catalog-and-selection.md` — catalog entry for
  `minimind-3` (local, offline, judgements-only capability tag).
- New spec: `docs/spec/03-runtime/24-local-inference-engine.md` — the in-process
  `LocalInferenceBackend` (llama.cpp / candle), the GGUF load path from
  `resources/models/`, the hot-swap contract for adapter versions, and how it
  plugs into the existing `Provider` trait so `TurnRouter` / `ProviderJudge`
  stay unchanged.
- New spec: `docs/spec/03-runtime/23-local-small-model-judgements.md` — the
  decision-log schema, curator pipeline, adapter deploy/rollback contract, and
  the rule-fallback precedence.

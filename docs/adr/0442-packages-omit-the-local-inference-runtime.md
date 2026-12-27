# ADR 0442: Packages omit the local-inference runtime by default

- Status: Accepted
- Date: 2026-12-07
- Related: 0417 (local small model), 0197 (portable package), 0434 (OS containment
  of tool calls)

## Context

ADR 0417 ships `qwen3-1.7b` through in-process llama.cpp. To keep the packaged
build honest, `scripts/check-llama-runtime.mjs` refuses to package when the
runtime DLLs (`llama.dll`, `ggml.dll`, `ggml-cpu-*.dll`) or any non-empty GGUF
weight file are missing, and `scripts/package-windows.mjs` calls it before doing
any work.

Both inputs are gitignored staged downloads rather than tracked files:

| Input | Produced by | Size |
| --- | --- | --- |
| Runtime DLLs | `scripts/fetch-llama-runtime.ps1` | prebuilt llama.cpp release |
| Weights | `scripts/fetch-local-model.ps1` (Hugging Face, `-Mirror` supported) | ~1.2 GB |

On a checkout that has not staged them, packaging stops with exit code 3 and no
artifact is produced at all. The router already degrades to rule-based routing
when the runtime or weights are absent, so the binary works without them; the
check exists to prevent shipping that degradation *silently*. The previously
delivered `win-unpacked` tree contains no `resources/llama`, so it was produced
under the skip path as well.

The project owner decided that builds made from this repository should not
depend on a 1.2 GB download, and that packages without local-model inference
are the expected default.

## Decision

**The build pipeline packages without the local-inference runtime by default.**

`scripts/build-pipeline.mjs` passes `--skip-llama-runtime` to
`scripts/package-windows.mjs` on every `pack` build. That flag is the mechanism
`package-windows.mjs` already documents: it announces the feature gap on stderr
and in the packaging log, then continues instead of failing.

The check itself is unchanged. `assertLlamaRuntime()` still guards every caller
that does not opt out, including a direct `package-windows.mjs` invocation.

Building a package that does carry local inference remains possible, but it is
now an explicit change rather than the default: stage both inputs, then remove
the flag from the pipeline command (or invoke the packaging script without it).

This amends the packaging clause of ADR 0417. ADR 0417's rule "packaging fails
early rather than shipping a bundle whose router cannot load llama.cpp" still
holds for callers that request the runtime; the pipeline now states up front
that it requests the fallback build instead.

## Consequences

- Default packages ship without `llama.dll`, `ggml*.dll`, and the GGUF weights.
  Local-model inference is unavailable in those builds and the router falls back
  to rule-based routing, as ADR 0417 already describes for a missing runtime.
- The packaging step no longer depends on reaching Hugging Face or the llama.cpp
  release host, and no longer needs 1.2 GB of staged weights on every machine.
- The degradation is announced on stderr (`package-windows: skipping the llama
  runtime ...`) and recorded in the pipeline log; it is not silent.
- A CI lane that stages the assets and expects them in the artifact must stop
  using the default pipeline command, or add an explicit opt-in flag later. Until
  then the default is the fallback package everywhere, not only on this machine.
- `scripts/check-llama-runtime.mjs` remains the guard for any path that does not
  pass `--skip-llama-runtime`.

## Alternatives

- **Stage the runtime and weights, keep the check as the only path.** Rejected as
  the default: it makes every checkout and CI runner pay a 1.2 GB download before
  it can produce a package, and a machine that cannot reach the download hosts
  produces no artifact at all.
- **Weaken or delete `check-llama-runtime.mjs`.** Rejected: the check is what
  stops a bundle with a loader that cannot start llama.cpp from looking healthy.
  The skip stays an explicit call-site decision.
- **Toggle through an environment variable.** Rejected: a stale shell variable
  would silently change what a build ships. A flag in the pipeline command is
  visible in the step fingerprint and in review.

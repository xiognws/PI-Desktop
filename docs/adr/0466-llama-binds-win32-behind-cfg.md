# ADR 0466: The llama runtime binds its Win32 calls behind `cfg(windows)`

- Status: Accepted
- Date: 2026-12-12
- Related: [ADR 0417](0417-local-small-model-minimind-for-judgements.md) · [ADR 0403](0403-rust-kernel-as-agent-runtime.md)

## Context

ADR 0417 chose to resolve the bundled llama.cpp runtime by hand —
`LoadLibraryExW` + `GetProcAddress` — instead of link-time binding, so that a
missing runtime degrades to the rule-based router instead of stopping the
sidecar from loading. The bindings live in `llama-sys`, in a private
`mod windows` that carries `#[link(name = "kernel32")]`.

That module was never gated. On Linux the crate compiled — the whole thing is
`#![cfg_attr(not(windows), allow(dead_code))]`, so nothing objected to a Win32
shim nothing would call — but the `#[link]` still reached the linker, and every
binary that depended on `agent-core` died with `-lkernel32` and no such library.
The practical effect: `nubo-proto` could not be built on Linux at all, so the
Rust kernel had no Linux artifact and the desktop fell back to the Node sidecar
on the one platform this port was opened for.

Two smaller things were true at the same time and made the gap easy to miss:
the bundle is `llama.dll` + `ggml.dll`, so even a linkage that succeeded could
never have loaded anything on Linux, and `build.rs` already degrades with a
warning when the import library is absent.

## Decision

1. **The Win32 surface is gated, not emulated.** `mod windows`, `Library` and its
   `Drop`, and the `_llama`/`_ggml` fields of `Runtime` are `#[cfg(windows)]`.
   Unix has no stub that pretends to dlopen: there is no `.so` to open.
2. **`Runtime::load` says why instead of failing to link.** On Unix it returns
   `RuntimeError::Missing` carrying "the bundled llama.cpp runtime is a Windows
   build; local inference is unavailable on this platform". That is the same
   error shape a Windows install without the runtime produces, so the caller's
   existing fallback — the rule-based router — is exercised unchanged.
3. **The Windows path is untouched**, byte for byte: same `LoadLibraryExW` flags,
   same symbol resolution order, same `Once`-guarded backend init and params-layout
   probe. Only its imports moved behind `cfg`.
4. **`nubo-proto` now has a Linux binary.** The desktop can start the Rust kernel
   as `<resources>/agent-core/nubo-proto` instead of the Node sidecar.

## Consequences

- A Linux build links and runs the agent kernel; local inference there reports
  itself missing, which is the documented behaviour for a build without the
  runtime rather than a boot failure.
- Gating by `cfg` means the Unix build carries a little dead code (the `Api`
  table and the safe wrappers are still compiled). The crate already accepted
  that with `allow(dead_code)`, and it keeps one definition of each wrapper
  instead of two divergent copies.
- Shipping a Linux runtime later is an additive change: un-gate `Library`, add a
  `dlopen`/`dlsym` branch behind `cfg(unix)`, and point `load` at `.so` names.
  Nothing about the entry points or the struct mirrors has to move.

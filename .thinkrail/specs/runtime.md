---
id: pi-desktop-runtime
type: module-design
title: PI-Desktop agent runtime and host core
parent: pi-desktop-architecture
---

## 驱动

Agent turns, tools, delegation, and persistence must stay observable and
cancellable across session switches, reloads, and restarts. Authoritative text:
`docs/spec/03-runtime/`.

## 决策

- `packages/agent-runtime` owns agent execution; `crates/host-core` owns
  persistence and authoritative host state.
- Smart mode runs a leader/worker pair in one turn: the orchestrator half and the
  delegate half are separate runtimes.
- Plugin hooks are invoked only on the orchestrator loop; the delegate runtime
  does not receive them.

## 不变量

- No state is assumed unchanged across an `await`.
- Every long-lived resource has an owner and a disposal path.
- Gate additions never widen what an armed gate allows; they only narrow it.

## 范围之外

Provider-specific wire formats and model catalogues.

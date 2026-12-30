---
id: pi-desktop-architecture
type: architecture-design
title: PI-Desktop architecture design
parent: pi-desktop-goal-and-requirements
---

## 驱动

The process model is frozen so that persistence, agent execution, and UI stay
independently replaceable. See `docs/spec/02-architecture/01-architecture.md`.

## 决策

Renderer -> Preload IPC -> Electron Main -> Rust Host Core / Node Agent Runtime
-> pi-ai / pi-agent-core. Electron Main stays a thin orchestrator; SQLite is
owned exclusively by Rust host-core; the renderer never touches SQLite.

## 不变量

- Agent execution never moves into the renderer.
- `packages/shared` never depends on desktop implementation code.
- Changing a frozen boundary requires an ADR under `docs/adr/`.
- Production TS modules stay below the architecture ratchet thresholds checked
  by `scripts/check-architecture.mjs`.

## 范围之外

Concrete protocol payloads and module internals belong to the subsystem nodes.

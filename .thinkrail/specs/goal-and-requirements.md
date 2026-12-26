---
id: pi-desktop-goal-and-requirements
type: goal-and-requirements
title: PI-Desktop goals and requirements baseline
---

## 目标

PI-Desktop is a released desktop application (Electron shell + Rust host-core +
Node agent runtime). The authoritative requirement text lives in
`docs/spec/00-baseline.md`; this node indexes it rather than restating it.

The optimization order it fixes, highest first: correctness, user data safety,
security, backward compatibility, architectural integrity, testability,
maintainability, delivery speed.

## 范围

In scope: the frozen process model, ownership boundaries, and the policy that
governs agent-assisted change (`AGENTS.md`, `CLAUDE.md`).

Out of scope: per-module design (see the subsystem nodes), and recorded
decision history (see `docs/adr/`).

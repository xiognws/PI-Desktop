---
id: pi-desktop-ux
type: module-design
title: PI-Desktop user experience
parent: pi-desktop-goal-and-requirements
---

## 目标

Renderer behaviour, interaction, accessibility, and i18n. Authoritative text:
`docs/spec/04-ux/`.

## 范围

Components, stores, keyboard shortcuts, and every user-visible string (which
must go through i18n).

## 范围之外

Business rules that belong behind a service or the host core.
## Decisions

- 2026-12-26: A user setting disables hardware acceleration (default off).
  It must be read before app ready, and while enabled the renderer
  crash-loop fallback marker is not auto-cleared. Source task:
  `.thinkrail/context/TASK-disable-hardware-acceleration.md`.

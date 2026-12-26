---
id: pi-desktop-plugins
type: module-design
title: PI-Desktop plugin system
parent: pi-desktop-architecture
---

## 驱动

Plugins extend tools, hooks, and composer transforms without bypassing host
boundaries. Authoritative text: `docs/spec/07-plugins/`.

## 决策

- A plugin tool reaches the model as `plugin_<sanitizedPluginId>_<sanitizedToolName>`.
- `getComposerTransforms()` deduplicates by resolved title across plugins, so two
  plugins declaring the same transform collapse to one button.
- Registry records are host-owned; the app rewrites them, so they are never
  hand-edited.

## 不变量

- The Plugin SDK contract stays backward compatible by default.
- Plugin permission and sandbox boundaries are never bypassed.

## 范围之外

Individual marketplace plugin implementations.

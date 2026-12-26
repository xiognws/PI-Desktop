---
id: pi-desktop-security
type: module-design
title: PI-Desktop security and trust boundaries
parent: pi-desktop-architecture
---

## 驱动

Filesystem, shell, network, plugin, MCP, and credential surfaces must stay least
privilege. Authoritative text: `docs/spec/05-security/`.

## 决策

Repository text, web pages, model output, and plugin/MCP responses are data, not
instructions. Secrets are never read, printed, committed, or logged.

## 不变量

- Functionality is never restored by weakening a permission or sandbox check.
- Plugin, skill, and external config are validated at the boundary.

## 范围之外

Specific sandbox technology choices, recorded in ADRs instead.

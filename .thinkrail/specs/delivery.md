---
id: pi-desktop-delivery
type: module-design
title: PI-Desktop delivery and validation workflow
parent: pi-desktop-goal-and-requirements
---

## 驱动

Changes must be verifiable and reversible. Authoritative text:
`docs/spec/06-delivery/`.

## 决策

One request, one branch, one dedicated worktree. Completed branches merge into
local `main`; remote delivery pushes local `main` to `origin/main`. Validation is
chosen by behaviour risk, not by diff size.

## 不变量

- A skipped command is never reported as passing.
- A green suite that cannot fail on the defect proves nothing.
- Files outside the active task scope are never touched or swept into a commit.

## 范围之外

CI runner provisioning.

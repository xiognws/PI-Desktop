---
id: TASK-disable-hardware-acceleration
type: task-spec
status: approved
parent: ux
---

# Disable hardware acceleration — user setting

## Request

Client renderer crash-loops on machines with unstable GPU acceleration
(`renderer.process.gone`, STATUS_BREAKPOINT). Existing mitigation is a one-shot
internal fallback marker (`<userData>/renderer-crash-loop.json`) that the app
auto-clears ~10 min into a healthy session, after which GPU is re-enabled and
crashes resume (observed 12-24 → 12-26). User approved the product-level fix:
a persistent user setting to disable hardware acceleration.
(User approval: "产品级代码修复 去做一下", 2026-12-26.)

## Decisions

- D1: New user-facing setting "Disable hardware acceleration" (boolean,
  default `false` = current behavior preserved for everyone else).
- D2: Storage follows the existing early-boot settings pattern in the main
  process (the mechanism used by `close-behavior.json`, to be confirmed during
  implementation). Must be readable BEFORE app ready. SQLite/host-core is NOT
  acceptable for this setting (boot-order constraint).
- D3: Consumed in the installation/boot path next to the crash-marker check
  (`apps/desktop/electron/main/installation.ts:69` area): when enabled →
  `app.disableHardwareAcceleration()`.
- D4: While the setting is enabled, the crash-marker auto-clear
  (`renderer-crash-loop.ts:116-129`) is skipped; marker semantics unchanged
  otherwise. Log line states the user opt-out.
- D5: Settings UI toggle in the renderer Settings window under the appropriate
  existing section, plus a "restart required" hint. All user-visible strings
  via i18n (zh + en).
- D6: IPC follows existing settings IPC patterns
  (`apps/desktop/electron/ipc/AGENTS.md`).

## Alternatives considered

- Keep relying on the internal fallback marker: rejected — one-shot, recurs.
- SQLite-backed setting: rejected — not readable before `app.ready`.
- GPU off for everyone by default: rejected — changes default behavior (§3).

## Delivery

AGENTS.md workflow: branch `feat/disable-hw-accel` + dedicated worktree from
local `main`; targeted checks (desktop typecheck, lint, unit tests of touched
packages); merge `--no-ff` into local `main`; re-validate merged `main`;
no push (publish not requested). Running portable clients keep the
`--disable-gpu` shortcut mitigation until rebuilt.

## Testing

- Boot decision unit test: setting on → `disableHardwareAcceleration()` called.
- Auto-clear skip unit test: setting on → marker not removed.
- Settings file read/write round-trip test.
- Existing marker tests stay green (behavior preserved when setting is off).

## Out of scope

- Multi-copy shared data directory (separate task).
- Rebuilding/redeploying portable clients.

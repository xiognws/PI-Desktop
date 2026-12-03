# UI and Feature Gap Plan

- Status: Proposed. No item is started; each is sized for a separate session.
- Date: 2026-12-03
- Baseline: app `0.22.5`; host-core schema v16; kernel is the default runtime
  (`PI_AGENT_CORE=node` is the rollback). Re-checked against that tree on
  2026-12-03: no item below is implemented yet.
- Sources compared: Claude Code, Codex, Cursor, OpenCode, Amp, as recorded in
  [03-capability-parity](../spec/01-product/03-capability-parity.md)
  (research snapshot 2026-11-30). That page tracks agent behaviour; this page
  tracks the interface and the places where a capability exists in one layer
  and is missing in another.
- Method: every row was checked in this tree. `present` means reachable from a
  user entry point, `partial` means a lower layer exists and an upper layer is
  missing, `missing` means a search found nothing. When this page and the code
  disagree, the code wins and the page is corrected in the same change.

## 1. Corrections to the verbal audit

These were stated wrongly before this page existed, and are recorded so the
plan is not built on them:

- **A user-editable file surface exists.** The preinstalled `pi.file-manager`
  plugin (`apps/desktop/resources/plugins/pi.file-manager/`) offers
  syntax-highlighted editing with save, plus rename, delete, new file, search
  and git decorations. The native `Files` tab is still read-only
  (`apps/desktop/src/components/workpanel/FilesTab.tsx:291`)
  — that is a duplication, not a missing feature.
- **A Git UI exists.** The preinstalled `pi.gitlens` plugin
  (`apps/desktop/resources/plugins/pi.gitlens/`) renders status, history,
  diff, blame, branches, stash and commit in the work panel
  (`apps/desktop/resources/plugins/pi.gitlens/main.js:422`).
  It is deliberately human-only: no agent tools, and no push/pull/fetch.
- **A first-run onboarding path exists.** `OnboardingChecklist`
  (`apps/desktop/src/components/OnboardingChecklist.tsx`)
  tracks provider, key, project, first prompt and plugin, driven by the host.
- **The model can drive a real browser.** The preinstalled `pi.browser`
  plugin registers a `Browser` tool with `click`, `fill`, `evaluate`,
  `console` and allowlisted CDP (`apps/desktop/resources/plugins/pi.browser/main.js:27`).
  The weak tool is the separate `BrowserExec`
  (`crates/host-core/src/tools/browser_exec.rs:26`),
  which is screenshot/DOM/text only.

## 2. Items

| Id | Item | State | Surface | Size |
| --- | --- | --- | --- | --- |
| U1 | Diagnostics surfaced in the UI | partial | renderer + IPC | M |
| U2 | Plan mode refuses the LSP tools it declares | defect | host-runtime gate | S |
| U3 | Inline edit (selection → instruction) | missing | renderer + host RPC | L |
| U4 | Per-hunk review actions | partial | host-core review + renderer | M |
| U5 | Side-by-side and word-level diff | missing | renderer | M |
| U6 | Commit from the review surface | missing | host RPC + renderer | M |
| U7 | Terminal tab in the work panel | missing | host PTY + renderer | L |
| U8 | Durable, whole-workspace rewind | partial | kernel + host | M |
| U9 | Cost in the status bar | partial | renderer | S |
| U10 | Semantic code search | missing | host + embedding runtime | L |
| U11 | One browser path for the model | partial | kernel + plugin | S |
| U12 | Native Files tab vs plugin duplicate | duplicate | renderer | S |

### U1 — Diagnostics surfaced in the UI

- **Today.** `LspDefinition`, `LspReferences` and `LspDiagnostics` are
  registered for the Node runtime
  (`apps/desktop/electron/main/runtime/sidecar.ts:767`)
  against a real language server
  (`apps/desktop/electron/main/lsp/tools.ts:159`), and the
  kernel declares the same three
  (`crates/agent-core/src/builtin_tools.rs:458`).
  The renderer has no Problems panel, no inline marker and no reference
  navigation; a search for `problems` / `diagnostic` in `apps/desktop/src`
  returns only markdown render timing.
- **Why it matters.** This is the single largest perceived gap against an
  editor-attached agent, and the expensive half already exists.
- **Change surface.** Add a session-scoped diagnostics channel: on file open
  (or on demand), ask the existing LSP client for
  `textDocument/publishDiagnostics`, cache per file, push to the renderer.
  Draw a Problems tab in the work panel and a gutter marker in the file
  viewer. Clicking a row opens the file at the range. Keep it read-only —
  ADR 0401 already fixes that boundary.
- **Acceptance.** A type error appears in the panel and in the gutter within
  one round trip after the file changes; clicking navigates to the exact
  line; no diagnostics appear for a file with no server.
- **Risk.** Servers must be created per workspace, not per query; reuse the
  existing pool. Do not start a server on app launch.

### U2 — Plan mode refuses the LSP tools it declares

- **Today.** `tool_activation.rs` states the `Lsp*` tools are read-only and
  stay available in contract modes
  (`crates/agent-core/src/tool_activation.rs:120`),
  but the host-runtime local-tool gate refuses every local tool except
  `BrowserPreview` in plan mode
  (`packages/host-runtime/src/agent-sidecar.ts:632`).
  A Plan turn that looks a symbol up receives `TOOL_DISABLED_IN_PLAN`.
- **Change surface.** Allow the read-only local tools (`Lsp*`,
  `AstSearch`) through the gate, or stop declaring them in contract modes.
  The first option matches ADR 0401 and the activation comment.
- **Acceptance.** In Plan mode, `LspDiagnostics` answers and every mutating
  local tool still fails closed; one test per branch.
- **Risk.** The gate is the only boundary for tools that bypass host-core
  permissions; any widening must be an explicit read-only allowlist.

### U3 — Inline edit (selection → instruction)

- **Today.** The native file viewer is read-only; the plugin editor supports
  typing and saving but no instruction-driven transform. The composer has no
  selection context. A search for `inlineEdit` finds only composer code.
- **Why it matters.** Cursor's core interaction is "select code, say what to
  change, see a diff". Nothing in this app closes that loop in place.
- **Product check.** [02-non-goals](../spec/01-product/02-non-goals.md)
  item 3 refuses "any editor surface driven by the user". A core inline-edit
  surface is that, so it needs a product decision or a different home (for
  example, the plugin editor). Do not start before that decision.
- **Change surface.** If approved: selection range + file path as composer
  context; a request that reuses the existing review snapshot path so the
  result lands as a review change, not a silent write.
- **Acceptance.** A selection transform produces a review diff with
  per-file rollback; cancelling leaves the file byte-identical.

### U4 — Per-hunk review actions

- **Today.** Review rollback is whole-file: `review.rollbackFile` takes one
  snapshot id (`packages/shared/src/protocol.ts:540`) and
  hunks are rendered as one list
  (`crates/host-core/src/review.rs:419`). There is no hunk
  id, no reverse apply, no accept/reject.
- **Change surface.** Give `ReviewDiffHunk` a stable index and range, add
  `review.rollbackHunk` that reverses only the selected hunk under the same
  post-tool hash guard, and render accept/reject per hunk. Reuse the
  existing lease and conflict reporting.
- **Acceptance.** Rejecting one hunk leaves the other hunks applied; a file
  edited after the snapshot still refuses with the existing conflict status.
- **Risk.** Partial reverse apply is the most likely place to corrupt a file;
  the hash guard must cover the whole file, not only the hunk.

### U5 — Side-by-side and word-level diff

- **Today.** One unified diff renderer for transcript fences, review cards
  and history (`apps/desktop/src/lib/diff-lines.ts`).
  No split view, no intra-line highlighting.
- **Change surface.** Pure renderer work: split layout that pairs blocks,
  plus a word-level segmenter for changed line pairs. Keep the line as the
  unit for colouring so the existed tokens and accessibility labels hold.
- **Acceptance.** Toggling split keeps scroll position and line numbers; no
  new colour token family is introduced; the existing diff token contract
  still passes `check:style-tokens`.

### U6 — Commit from the review surface

- **Today.** Git is a plugin view; the review panel can roll back but not
  commit. There is no host RPC for stage/commit
  (a search for `git_commit` outside the plugin returns nothing).
- **Change surface.** Add read-only `git.status` and guarded
  `git.stage` / `git.commit` RPCs in host-core using the existing
  `GitRunner` (`crates/host-core/src/session_worktrees/git.rs:111`),
  then a commit box in the review panel that stages the reviewed paths.
  Follow the plugin's rules: no shell strings, argument arrays, no network.
- **Acceptance.** Staging from the review panel commits exactly the reviewed
  files; a repository with no identity fails with an actionable message; no
  push or fetch is introduced.
- **Note.** `pi.gitlens` keeps its own UI; this item is about committing the
  change the agent just made, not about replacing that view.

### U7 — Terminal tab in the work panel

- **Today.** `WorkPanelTabKind` has no terminal kind
  (`apps/desktop/src/lib/work-panel-tabs.ts:1`);
  no xterm dependency; the host already keeps a persistent shell runner for
  tool calls (`crates/host-core/src/tools/shell_session.rs`),
  but that is command plumbing, not an interactive PTY.
- **Change surface.** A PTY owned by Electron main (ConPTY on Windows, pty on
  POSIX), one session per work-panel tab, bounded scrollback, explicit
  opt-in in Settings. The host retains its existing tool shell; sharing one
  interpreter between a user terminal and a tool is not proposed.
- **Acceptance.** A user opens a terminal, runs a long command, switches
  tabs and comes back to the same buffer; closing the tab kills the process
  tree; the AppContainer/sandbox work (G2) is not bypassed.
- **Risk.** A user-driven shell is the widest privilege this app would hand
  a panel; it must be off by default and clearly labelled.
- **Prerequisite status.** G2 is delivered on the tool path
  (`docs/spec/01-product/03-capability-parity.md`): sandbox mode is persisted
  and enforced for tool calls, and `execute_code` runs inside an AppContainer.
  The bash, browser and formatter tools are not wired to that seam yet, so a
  PTY tab has no contained path to reuse today.

### U8 — Durable, whole-workspace rewind

- **Today.** Kernel checkpoints are snapshots of the transcript, capped at
  32 and process-local; the module explicitly does not restore files
  (`crates/agent-core/src/checkpoint.rs:12`).
  G1 notes the list is empty after a restart. File rollback exists only per
  review snapshot.
- **Change surface.** Persist turn-start snapshots (workspace hash plus
  changed-file blobs) under the data directory, and add a rewind that
  restores files and truncates the transcript together. Reuse
  `review.rollbackFile` for the file half rather than a second restore path.
- **Acceptance.** After an app restart, a rewind to a turn before the
  restart restores the same file bytes and transcript; a partially
  completed restore reports which half failed.

### U9 — Cost in the status bar

- **Today.** Per-turn cost is computed and durable (ADR 0419) and shown in
  the turn capsule
  (`apps/desktop/src/features/chat/transcript/TurnUsageCapsule.tsx:118`)
  and the context inspector
  (`apps/desktop/src/features/chat/context-usage/ContextCostKpis.tsx:68`).
  The status-bar segment list has no cost entry
  (`apps/desktop/src/features/shell/surface-status.ts:49`).
- **Change surface.** One `StatusBarCost` segment plus its customize-menu
  entry and i18n key. Hide it when the model has no catalog price, matching
  the pricing module's "no price means no cost".
- **Acceptance.** A priced session shows a running total that matches the
  inspector; an unpriced model shows nothing rather than a zero.

### U10 — Semantic code search

- **Today.** `fsIndex` / `fsSearch` are filename matching over a walked
  listing (`packages/host-runtime/src/fs-index.ts:237`);
  `Grep` is regex; `SessionSearch` searches transcripts. No embedding or
  vector store exists (the only "embedding" hit is prompt text).
- **Why it matters.** On a large repository, "find the code that does X" is
  still keyword-shaped.
- **Change surface.** Two options, and this needs a product decision:
  1. local embeddings through the existing `llama-sys` path (no per-call
     cost, larger install);
  2. provider embeddings (smaller install, per-call cost, sends code out).
  Storage would be a new host table beside the file index, rebuilt on
  demand.
- **Acceptance.** A query with no literal token overlap returns the
  responsible file in the top N; deleting the index degrades to today's
  behaviour with no error.

### U11 — One browser path for the model

- **Today.** `BrowserExec` (screenshot/DOM/text, no clicking, no typing, no
  session reuse — `crates/host-core/src/tools/browser_exec.rs:26`)
  and the plugin `Browser` tool (real interaction) both exist. The stronger
  one is only discoverable through ToolSearch and only when `pi.browser`
  is enabled.
- **Change surface.** Keep one tool for the model. Preferred: make the
  plugin `Browser` the single entry and retire `BrowserExec` from the
  declared catalog, or fold its one-shot read into `Browser` as a
  non-persistent action. Align `PLAN_SAFE_ACTIONS` with U2.
- **Acceptance.** No two tools claim "browse"; a Plan session can snapshot
  and cannot click; a browser-disabled workspace gets a message naming the
  plugin, not an empty screenshot.

### U12 — Native Files tab vs plugin duplicate

- **Today.** Two file surfaces: the read-only native tab and the editable
  plugin view. Users meet the read-only one first because it is a built-in
  tab kind.
- **Change surface.** Decide which is canonical. Cheapest honest option:
  the native `Files` tab offers "Edit" that opens the plugin at the same
  path, rather than growing a second editor. Do not implement a third
  editor in core.
- **Acceptance.** A file opened in the native tab can reach an editable
  surface in one action; there is exactly one editor implementation.

## 3. Recommended order

Cheapest visible wins first, ambiguous product boundaries last.

1. **U2** — a one-file gate fix that makes an already-declared capability
   work as documented.
2. **U9** — one segment and one i18n key; the data already exists.
3. **U1** — the largest perceived gap, and the server half is paid for.
4. **U12, U11** — remove duplication before adding surface.
5. **U4, U5, U6** — the review loop: hunk actions, diff modes, then commit.
6. **U8** — durable rewind on top of the review rollback path.
7. **U3, U10, U7** — each needs a product decision and a larger budget.

## 4. Decisions this page asks for

1. **U3 inline edit vs non-goal 3.** Accept it as a core interaction, or
   park it in the plugin editor. This decides whether non-goal 3 is amended.
2. **U10 embedding source.** Local model (install size) or provider (code
   leaves the machine). This is a privacy decision, not a scheduling one.
3. **U7 terminal.** Whether a user-driven shell is ever in scope, and if so
   whether it is opt-in with the sandbox (G2) as a prerequisite.
4. **U11 browser.** Whether the plugin is the single browser and
   `BrowserExec` is retired, or the built-in stays as a fallback.
5. **U6 commit authority.** Whether the review panel may commit, or commit
   stays a human action in `pi.gitlens` only.

## 5. Execution rules for whoever takes an item

- One item per change. Do not bundle two ids because both touch the same
  file; the smallest coherent change lands first (§ 6 / § 15 of
  `AGENTS.md`).
- Read the nearest `AGENTS.md`, the package `README.md`, and the ADRs the
  item names before editing. U3, U7, U8, U10 also need a new ADR.
- An item that changes a user-visible string ships all nine locales at key
  and interpolation parity; a new CSS colour goes through `--ds-*` tokens
  and passes `node scripts/check-style-tokens.mjs`.
- Update this page in the same change: the `State` cell moves, and a row
  leaves the table only when it is implemented or refused.
- When an item contradicts a non-goal, stop and get the decision in § 4
  first; do not amend a non-goal inside a feature commit.

## 6. Verification per item
- U1, U5, U9, U12: renderer component tests plus a real path check; no
  Electron E2E unless the owner asks.
- U2, U4, U6, U11: host-side unit tests for the gate, hunk reverse apply,
  git argument construction and tool catalog; one integration test at the
  boundary each.
- U3, U7, U8, U10: an ADR first (they touch architecture, data ownership or
  the security boundary), then implementation with a user-path test.
- Every item runs `node scripts/check-style-tokens.mjs`,
  `pnpm --filter @pi-workspace/desktop typecheck`, and the touched package's
  tests. i18n keys stay at nine-locale parity.

## 7. Deliberately out of scope

- Multi-agent dashboard (excluded by the request that produced this page).
- A second editor implementation in core (U12).
- Push, pull, fetch or force from an agent surface (U6 keeps `pi.gitlens`
  human-only and local-only).
- Any change to the sandbox boundary (G2) hidden inside a UI item; U7 lists
  it as a prerequisite instead of relaxing it.
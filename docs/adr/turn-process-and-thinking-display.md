# ADR turn-process-and-thinking-display: Turn process and thinking presentation

- Status: Accepted
- Date: 2026-09-17
- Amended: 2026-10-22, 2026-11-04, 2026-11-27, 2026-12-02
- Issues: #510, #461, #1806, #2094
- Amends: D071, [ADR 0242](0242-delta-only-streaming-updates.md)

## 2026-12-02 amendment: narration stays in the flow, batches fold inline

The 2026-11-27 `D702` model folded a whole turn behind one disclosure, so a
completed turn collapsed to a single header that hid its intermediate narration
along with its tools. `D704` supersedes that outer fold. Each loaded assistant
turn now renders its process inline in the reading column:

- Intermediate narration paragraphs stay visible, in `--ds-text-secondary`, so a
  reader sees what the agent said between steps without expanding anything.
- Each contiguous batch of tool/search/thinking work collapses as its own
  one-line activity-group header (composition phrase + non-truncating operation
  count), exactly as before; a standalone `Bash`/run row renders on its own line
  between groups.
- The answer renders below the narration in primary ink.

There is no top-level `TurnProcess` disclosure anymore. The turn is the
`.turn-narration` wrapper plus the per-batch groups and run rows inside it. The
`Auto-fold finished groups` switch keeps its meaning for the batch groups and
the Thinking rows inside them; it no longer has a turn-level row to decide. The
three `Transcript display` modes keep their per-batch grouping (`flat` renders
rows without group wrappers, `command-first` lifts run rows out, `fully-folded`
keeps run rows inside their group); they no longer describe an outer fold. Live
work still never folds.

The decision is the one the product parity work demanded: the reference client
keeps narration and folds batches, and a single whole-turn fold could only hide
the narration it never meant to hide. Details, tests, and the configuration
contract below are unchanged except where this section says otherwise.

## Context

A model can alternate reasoning, tool calls and progress text many times before
answering one user request. Separate activity groups leave those progress
messages at the same visual level as the answer, while one flat process
container still leaves long tool/search sequences difficult to scan. Some
readers also need a thinking indicator without rapidly changing reasoning text.

## Decision

One unified turn-process presentation applies to every loaded assistant-turn
entry. Since the 2026-12-02 amendment (`D704`) it projects each turn into inline
narration — visible intermediate prose plus one-line batches of work — followed
by its trailing answer, instead of one collapsible disclosure. Thinking, tools,
intermediate assistant text and the turn's `Bash` run rows keep their original
order in that flow. A trailing assistant text stays visible
while streaming; if later tool or thinking activity follows, that text moves into
the narration without changing the stored message. There is no semantic
final-answer marker in `UiMessage`, so the renderer does not guess intent from
wording. User/system messages and compaction dividers retain their existing turn
boundaries.

The turn renders no top-level process disclosure. Every row the turn produced
before its answer stands inline: intermediate narration stays visible in
secondary ink, each contiguous activity batch is its own one-line group header,
and standalone `Bash`/run rows sit on their own lines. The answer stays below
them in primary ink. A reader who wants less height folds the individual batches
(`Auto-fold finished groups`) instead of hiding the narration with them; there is
no single turn-level row to open or close. When the turn produced no final text,
its error or pending-action surfaces remain visible exactly as before.

The display mode decides how that inline activity is grouped.
`AppSettings.transcriptDisplayMode` is one of `flat`, `command-first`, or
`fully-folded`; an absent or unknown value resolves to `fully-folded`. Every
mode keeps the narration visible; only the batch grouping changes.

- In `fully-folded`, contiguous activity forms ordinary activity groups: one
  contiguous tool/search/thinking/Bash segment between ordinary assistant
  progress paragraphs. A `Bash`/run row stays inside the group around it, so a
  command reads as another line of that group. Existing Task topology remains
  its segment's container and is not duplicated inside an ordinary activity
  group.
- In `command-first`, ordinary activity groups still render, but every
  `Bash`/run alias is lifted out as a standalone row beside them: adjacent calls
  stay separate and a row's detail stays closed until the user opens it. A
  normal assistant progress message and a command both end the current group.
- In `flat`, no activity group wrappers render at all. Tools, commands, thinking
  and progress rows follow transcript order, with tool details collapsed.

In `command-first` and `fully-folded`, a group appears only when at least two
items are visible under the current thinking preference. A singleton uses its
item disclosure directly, and hidden thinking does not create a redundant
wrapper.

`keepCommandsExpanded` is deprecated. It is retained only so persisted settings
still load, is no longer exposed in Settings, and is not read for rendering; new
writes store `transcriptDisplayMode`.

Group folding defaults are unified across modes. Every ordinary group of a turn
stays open while that turn is active, whether or not it still owns the live
segment, so work never folds away mid-run. After the turn settles, ordinary
groups with at most four visible items stay open, larger groups of plain tool
rows start closed, and Task topology groups stay open. A group that still renders
a Thinking row stays open too: with `Show thinking` on the reasoning is content
the reader asked to see. Tool, search and run-row payloads keep their own closed
  defaults. Explicit user choices remain authoritative.

The 2026-11-04 amendment (`#2094`) replaces those settled defaults. A settled
turn now folds both nested levels: its activity groups and every Thinking row
that is no longer streaming start closed, so expanding a completed turn reads as
a list of headings. Two opt-out settings carry the choice.
`autoCollapseSettledGroups` (`Auto-fold finished groups`) folds settled groups
whatever their size, and when it is off every settled group stays open - the
four-item tier is retired, because a switch labelled auto-collapse must not still
collapse something. `autoCollapseThinking` (`Auto-fold finished thinking`) folds
completed reasoning, and when it is off every rendered reasoning row stays open.
The 2026-11-27 amendment (`D702`) had extended the first switch to a turn-level
process disclosure; the 2026-12-02 amendment (`D704`) removes that disclosure, so
the switch again decides only the batches and Thinking rows inside the inline
narration. It stays offered in every layout on that narrower meaning.
`Auto-fold finished thinking` remains a sub-row of `Show thinking`, and
hiding a sub-row never writes a value, so the stored choice survives toggling its
parent. The group level no
longer inherits open state from the reasoning it contains: closing a group hides
expanded reasoning inside it, and reopening restores each row's own answer, so
the two levels never cancel each other out. Live work still never folds: a
running turn, or a group that still owns a running tool or delegation, stays
open. Because a folded group is a single line, its header now states the
composition instead of a generic count - the actions it contains, joined with the
locale's own list wording, capped at three with "and more", followed by the call
count as a separate token that ellipsizes last (`搜索并读取文件 · 12 次操作`).
Reasoning is named in that sequence but is not an operation, and a reasoning-only
group counts steps instead. The group header no longer renders an issue counter:
a failed call is reported by the row that failed, and repeating it on the group
added noise without adding information.

There is no turn-level process header since the 2026-12-02 amendment (`D704`):
the narration is visible inline, so no row has to summarize and fold it. The
per-batch group header states what its batch did (composition + count, above),
and the answer follows in primary ink. Live stage names (compaction, recovery,
reasoning) still render through the runtime activity indicator on the row that
owns the live step, not through a turn-level header, so a momentary stage is
still named while the turn runs.

The group headers keep the released v0.20.1 hierarchy: a grouped body indents
its child rows by 12px, with the group's collapse rail in that gutter —
invisible at rest, a 2px bar on hover or focus, collapsing the group when
clicked. There is no outer turn fold to share a left edge with, and a
review-backed Write/Edit stays a single tool-level row whose only header is the
file header above its diff body.

The thinking preference is a boolean `showThinking`. With it on, every visible
Thinking row expands by default in all three display modes and the user may
collapse each row independently; an expanded row shows the full reasoning
markdown, while a collapsed row shows only the Thinking indicator with no summary
or excerpt. With the preference off, no completed reasoning row renders; only a
live whole-run `TextShimmer` `Thinking` indicator remains while reasoning is
actively streaming. The shimmer is a 1.2s linear sweep with a 220ms fade — no
spinner, pulsing dot, or per-character animation — and stays static under
reduced motion. The stored reasoning is retained, so turning the preference back
on restores the rows. Hidden thinking never creates an empty group wrapper.

The leaf default that an earlier decision first introduced was later removed.
Except for the display-mode Thinking defaults above, item payloads never open
themselves: a tool-call, hosted-search or plan row stays a header row until the
user opens it, wherever it sits in the group, and this holds regardless of the
thinking preference. Group defaults are unchanged, and opening a closed ancestor
still exposes the retained item choices without opening all descendants.

Each header toggles only its own level. Parent and child states are independent:
closing a parent preserves descendant choices, reopening restores them, and
sibling groups do not form an accordion. An explicit choice belongs to its own
level alone and never pins an ancestor. Reading protection is transient: while
focus or a selection is inside a level, an automatic close is deferred for that
level and its ancestors, and leaving the content hands control straight back to
the automatic default. Manual choices survive streaming, completion, preference
changes, reparenting from singleton to group, and row remounts while the owning
retained session pane remains alive. Pane eviction, session deletion, or renderer
restart releases this presentation memory; it is not stored in messages or host
settings.

Search/navigation reveals the ancestor path its target needs: the activity group
that owns the named message, where one exists. Item-level targeting is not part
of this change, so each row's own details stay behind its own disclosure.
Replaying the same request does not repeatedly override a later manual close.
Reasoning hidden by the preference stays hidden until the user turns
`showThinking` on. Assistant errors, stopped trailing partial answers,
permission/question/plan/goal decisions, and any other pending action surface
remain reachable inline and are never hidden inside a folded batch.

Settings → AI → Defaults exposes a `Show thinking` boolean that persists as the
optional `showThinking` `AppSettings` field, and a `Transcript display`
segmented control with the labels `Flat`, `Commands first`, and `Fully folded`
that persists the optional `transcriptDisplayMode` field. Absent and invalid
`transcriptDisplayMode` values resolve to `fully-folded` in both the renderer and
main-process settings normalizers. Absent and non-boolean values for
`showThinking` fall back to the legacy `thinkingDisplayMode` field: an explicit
`compact` hides reasoning while `detailed`, an unknown value, or an absent field
shows it. The legacy `thinkingDisplayMode` and deprecated
`keepCommandsExpanded` fields are retained for persisted-settings compatibility
and are no longer exposed in the UI. `keepCommandsExpanded` is also no longer
read for rendering. These preferences change presentation only; they do not
alter provider thinking levels, runtime/model context, stored reasoning, export,
permissions, execution, or copy payloads, and the thinking preference does not
control activity-group folding. Per-batch group headers use recorded timing,
direct tool/search counts, and running state; they do not double-count delegated
child work or treat a failed child as a failed assistant turn. A batch header does
not repeat issue counts; the tool row that failed reports them.

## Consequences

- Inline narration keeps intermediate prose readable without a gesture and folds
  only the batches of work, so a long turn stays scannable without hiding what
  the agent said. The answer remains reachable below the narration.
- Group folding defaults are unified across display modes: active work stays
  visible, small completed ordinary groups and Task topology groups stay open,
  and larger ordinary groups start closed. Explicit disclosure choices are
  preserved regardless of the thinking preference.
- With `showThinking` off, no completed reasoning row renders; only the live
  whole-run TextShimmer `Thinking` indicator remains while reasoning streams.
  Stored reasoning is retained and reappears when the preference is turned back
  on.
- `transcriptDisplayMode` keeps the three layouts available and defaults to the
  released `fully-folded` layout. `flat` removes group wrappers, `command-first`
  lifts commands to standalone rows, and `fully-folded` keeps commands in their
  groups; all three keep narration visible and reading the mode while rendering
  repaints the transcript immediately instead of waiting for new messages.
- With `showThinking` on, Thinking rows default expanded in `flat`,
  `command-first`, and `fully-folded`.
- There is no turn-level process header: the narration is inline, so status,
  duration and tool count that used to live on it are now read from the batch
  headers and the runtime activity indicator on the live row.
- Disclosure memory is pane-owned presentation state with stable group and item
  identities; it is neither a persisted transcript contract nor a central
  workflow-store concern.
- This groups loaded transcript entries only; it does not reconstruct unloaded
  history or join turns across compaction boundaries.
- A settled turn folds its batches and its finished reasoning by default, and the
  two switches are the only way to keep them open; there is no turn-level row to
  fold, so the `Auto-fold finished groups` switch decides only the batches and
  Thinking rows inside the inline narration. The four-item tier and the
  "reasoning keeps its group open" rule are gone, so the levels cannot cancel
  each other out.
- A folded batch header names the actions it contains and appends the operation
  count; reasoning is named but not counted, and a failure is left to the tool
  row that reports it.

## Validation

For the 2026-09-20 amendment, the request explicitly limits validation to static
checks and compilation. The linked E2E scenarios describe intended behavior for
source and design review; no unit, component, integration, browser, Electron, or
E2E tests are added or run for this amendment. See
E2E-CHAT-turn-process-and-thinking-display for the synchronized scenario text.
For the 2026-09-27 amendment, `apps/desktop/test/turn-process.test.mjs` covers
the default selection, and `pnpm test:e2e:transcript-disclosure` exercises
active-to-completed collapse and user-open retention in real Chromium.
For the 2026-10-16 amendment, `apps/desktop/test/thinking-visibility.test.mjs`
covers the `showThinking`/legacy `thinkingDisplayMode` resolver precedence, and
the i18n catalog tests cover the new `settings.showThinking` copy. The UI,
resolver, and E2E scenarios are validated on the integration candidate; see
E2E-CHAT-turn-process-and-thinking-display for the synchronized scenario text.
For the 2026-10-22 amendment, issue #1806 was reproduced in the React/Electron
transcript harness: after settlement, a small activity group and reasoning rows
were collapsed behind the closed turn process. The amendment keeps groups of up
to four visible items and Task topology groups open, and leaves Thinking rows
expanded by default when `showThinking` is on. The transcript E2E now covers
active-to-settled disclosure behavior, while oversized groups and tool payloads
remain closed by default. See E2E-CHAT-turn-process-and-thinking-display.
For the 2026-10-21 amendment, `apps/desktop/test/turn-process.test.mjs` covers
mode segmentation, including `flat`, `command-first` and `fully-folded`, and
header phase precedence. `apps/desktop/test/transcript-display-modes-ui.test.mjs`
covers the renderer wiring for distinct mode segmentation, Thinking-row defaults
and the whole-run `TextShimmer` used for a collapsed or hidden Thinking
indicator.
`apps/desktop/test/transcript-display-mode-settings.test.mjs` covers the
Settings row label and search indexing, and
`apps/desktop/test/settings-roundtrip.test.mjs` covers normalization, write
validation and the `fully-folded` default. See
E2E-CHAT-turn-process-and-thinking-display for the synchronized scenario text.
For the top-level header amendment on 2026-10-22,
`apps/desktop/test/turn-process-header.test.mjs` renders the top-level header and
covers status, duration, tool count, inline-caret order and the absence of issue
counts in both completed and failed turns;
`apps/desktop/test/turn-process-header-style.test.mjs` covers the hairline,
text-only hover and the inline caret position, while `turn-process.test.mjs` and
`transcript-style.test.mjs` continue to cover phase precedence and the shared
header geometry. See E2E-CHAT-turn-process-and-thinking-display for the
synchronized scenario text.
For the 2026-10-24 automatic-folding amendment,
`apps/desktop/test/activity-group-folding.test.mjs` covers the settled group
defaults, and `pnpm test:e2e:transcript` exercises the automatic turn and group
folding, transient reading protection, manual-choice locality and `Show thinking`
behavior in real Chromium. The same suite measures the activity issue counter's
inline layout at 320/800px and 100%/150% zoom in English and Simplified Chinese.
See E2E-CHAT-turn-process-and-thinking-display.

For the 2026-11-04 amendment, `apps/desktop/test/activity-group-folding.test.mjs`
covers both settled defaults, the two switches, the group-label composition
(three-name cap, reading order, reasoning-only step count) in every shipped
locale, and the source contracts for the header tokens, the non-truncating count
and the removed issue badge; `apps/desktop/test/transcript-folding-settings.test.mjs`
covers the resolver defaults, normalization and write validation at both
boundaries, the sub-row gating and the settings-search index. The transcript
disclosure E2E suites were not run for this amendment; E2E-CHAT-turn-process-and-thinking-display
carries the synchronized scenario text for the integration candidate.

For the 2026-11-27 amendment (D702),
`apps/desktop/test/activity-group-folding.test.mjs` covers `turnProcessStartsOpen`
(a running turn always opens; a settled turn folds only while the switch is on)
and `apps/desktop/test/transcript-folding-settings.test.mjs` covers the wiring:
the switch is not gated by the display mode, and `TurnProcess` reads
`autoCollapseSettledGroups` instead of folding on liveness alone.

For the 2026-12-02 amendment (D704), the inline narration replaced the outer
fold, so `turnProcessStartsOpen` and the `TurnProcess` component are removed.
`apps/desktop/test/turn-process-header.test.mjs` renders `AssistantTurn` and
covers narration-before-answer ordering with no top-level `turn-process` wrapper;
`apps/desktop/test/turn-process-header-style.test.mjs` covers the `.turn-narration`
column, secondary-ink prose, per-batch group headers and rail, and the absence of
the old fold styles. `apps/desktop/test/transcript-live-turn.test.mjs` covers the
non-tail live turn rendering inline. `apps/desktop/test/turn-process.test.mjs`
keeps mode segmentation and `turnHasStreamingRows`/`liveHistoryTurnId`, with the
removed header-phase cases deleted. The transcript disclosure E2E suites were not
run for this amendment; E2E-CHAT-turn-process-and-thinking-display carries the
synchronized scenario text for the integration candidate.

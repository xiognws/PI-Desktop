# Official Enhancements

One plugin for three enhancement capabilities, configured from its own settings
window. Standalone installs start with suggestions, prompt enhancement and titles
on; the bundled Desktop copy starts with only titles on.

| Capability | Where it shows | Switch |
|---|---|---|
| Next-message suggestion | The message you are likely to send next, shown in the composer placeholder after a turn ends; <kbd>Tab</kbd> accepts it | `predictionsEnabled` |
| Prompt enhancement | The **Enhance prompt** action on the composer | `promptEnhancementEnabled` |
| Session titles | The session's title in the sidebar, after its first exchange | `titlesEnabled` |

The settings window is a single scrolling surface. The changed-files card moved
to the host: it is rendered natively under the last reply, not by this plugin.
The settings window is a detached panel (`ui.panel`), not a work-panel view: it
opens on its own from the command palette (**Enhancements: Open Settings**) or
the plugin row, so it never occupies the sidebar the conversation is read in.
Each capability has one on/off button, and its controls appear only while it is
on.

The plugin declares **no `contributes.settings`**, so Pi Workspace's generated
plugin settings sheet shows nothing for it: there is exactly one surface, and
it cannot drift out of step with a second copy of the same values. The defaults
therefore live in `main.js`, not in the manifest.

## Editable instruction prompts

The three model-backed capabilities each have one editable instruction. It is
sent as the completion's `system` message; the data it acts on always travels
as the user message, so a prompt can be rewritten without reproducing the
plugin's data layout:

| Capability | Editable prompt | What is sent as the message |
|---|---|---|
| Next-message suggestion | `predictionPrompt` | the tail of the conversation |
| Prompt enhancement | `enhancementPrompt` | the draft |
| Session titles | `titlePrompt` | the first user message and the first reply |

The editors **save themselves**: typing stays local for 600 ms, then one write
covers every changed prompt, and leaving the field or closing the window writes
immediately. There is no Save button to press and nothing to remember to press.
Clearing a field is not saved as an empty instruction — the plugin would keep
the previous text — so an emptied editor puts the built-in instruction back when
you click away, which is the whole of the old **Defaults** button. Each prompt
is capped at 8,000 characters.

## Next-message suggestion

After a completed turn, one request produces up to three distinct alternatives.
The default is one. Up/Down cycles the group, Tab fills the draft without sending,
and Esc dismisses it. Two independent switches enable a left `composerControl`
slot with navigation and acceptance, and a regenerate action. The latter spends
one more request; failure leaves the previous group in place. Both start off.

On hosts advertising `composerSessionSuggestions`, unused groups and the selected
index survive switching sessions in this window, including a result delivered
while away. The cache is bounded to 64 sessions, never persisted. Edits, attachments,
acceptance, dismissal, a new turn, disabling suggestions or unloading invalidate
the group. Older hosts use grouped or single-line offers with their normal expiry.

Which model writes it, in order:
1. **The model picked in the settings window**, while it is available.
2. **The session's model** — the model this conversation will answer with
   (`session.getActive().modelKey`). This is what the picker's first option,
   "Follow the session model", resolves to.
3. **The model the last session used** — remembered by the plugin, because the
   host no longer has an app-wide default model. It is not a default anyone
   sets; it is the last choice a conversation made.

The data sent is the tail of the conversation (six messages, 400 characters
each, read with `session.listMessages` under `session.read.all`) and each candidate
is normalised to one line: labels, quotes and line breaks are stripped, and it
is capped at 120 characters because a placeholder shows a single ellipsised
line. `session.getLlmContext` is deliberately unused: the host only serves it
from inside one of the plugin's own tool calls, which a turn-end handler is not.

The read has to be granted: under `session.read.own` — the pre-ADR 0339 default —
`listMessages` answers only for sessions the plugin imported itself, so the
user's own conversations are refused. That refusal used to be swallowed by an
empty `catch` and reported as `not-visible`, which is why the capability looked
unimplemented. It is now reported: a refused read keeps the suggestion off,
spends no completion, and puts the host's error code in the settings window.
`listMessages` answers `{ items, nextCursor? }`, and the excerpt is rendered from
`items` — reading a `messages` field yields an empty excerpt that costs a
completion and produces nothing.

A suggestion is skipped without spending a completion when the switch is off,
the turn did not complete, the turn belongs to a session the user is not looking
at (the host only reports the visible one), a suggestion was already produced
for that turn, or the host predates the channel. The plugin budgets the host's
8 completions per rolling minute itself: suggestions may take 3, titles 3, and
prompt enhancement or the model test are user-initiated. The host still enforces
the real limit.

**Host requirement.** This capability needs the composer suggestion channel
(`composer.suggest`). On a host without it the plugin says so in its window and
never spends a completion on a suggestion it could not show.

**Thinking level.** All three model-backed capabilities can pin a reasoning level. While no model
is pinned the picker offers every level the host knows (`off`, `minimal`, `low`,
`medium`, `high`, `xhigh`, `max`); once a model is pinned it offers only what
that model reports. A level the answering model does not support is snapped to
the nearest one it does, weakest to strongest, instead of being dropped
silently; a stored level outside the host's vocabulary is discarded on write.

## Prompt enhancement

Declared as `contributes.composerTransforms`, so the host invokes it only after
an explicit user action and hands it the draft alone — no transcript, no
attachments, no paths. The plugin sends that draft to the resolved model (the
picked one, else the model the Composer named, else the session's) with a
rewrite instruction and returns the rewritten text; the
host applies it to the composer with one-step undo. The **Test model** button
makes one small completion so a misconfigured provider is visible early.
The default rewrite leads with the user's goal, keeps a simple request short,
and numbers independent tasks. It preserves language, facts, uncertainty,
negations and approval boundaries, without answering or adding requirements.
When disabled, no rewrite or model test starts, and pending results are ignored.
The installed host still lists the manifest-declared Composer action; trying
it while off explains how to enable it again.

## Session titles

Modelled on an upstream session-title plugin, and using the host's dedicated
contract (ADR 0323) rather than a general transcript read:

- The plugin listens for `session:turnEnded`. Only `reason: "completed"` turns
  are titled; aborted and failed turns are not.
- `session.getAutoTitleContext({ sessionId })` decides eligibility: it answers
  `null` once the stored title is no longer a placeholder, so a manual rename —
  or an earlier title — always wins. It returns only the first user message and
  the first reply, each bounded.
  A nonempty path-only first message is eligible. The built-in instruction uses
  an established topic if the reply makes it clear, otherwise a short file or
  folder name without inventing a task. Title generation does not open the file.
- The reply is cleaned the way the reference plugin cleans it: a `Title:` label,
  wrapping quotes or brackets, collapsed whitespace and trailing punctuation are
  stripped, then the text is cut to the configured length (48 by default, 16–80,
  and never past the host's own 80-character limit).
- `session.setAutoTitle({ sessionId, expectedTitle, title })` is a
  compare-and-set: a rename that lands while the model is thinking is not
  overwritten, and a refused write is not retried.
- One session titles one turn at a time. A newer turn arriving mid-flight is
  queued and runs after the current one finishes, so two titles never race for
  the same session. A repeated `turnId` is ignored, and the listener is removed
  on unload.

## Changed-files card (moved to the host)

This capability used to live here as an `entryExtra` block. It moved to the
host's own transcript, and the plugin now has no renderer module and no slot
registration.

The move happened while `pi.session.listMessages` was gated by
`session.read.own`, which answers only for sessions the plugin imported itself,
while `pi.session.getLlmContext` is served only from inside one of the plugin's
own tool calls. A card that needs "the tool calls of the turn that just ended"
therefore had no legal data source.

ADR 0339 / host PR #2092 removed that obstacle for reads by adding
`session.read.all`, which this plugin now declares (see **Permissions**). The
card still stays in the host: it is transcript chrome, and the host already owns
the transcript it belongs to.

## Settings

The three capabilities use the plugin's own settings record. Nothing is
declared in `contributes.settings`; defaults are in `main.js`. The window writes
through the plugin process, so one sanitizer decides what is valid and the page
renders the value that came back:

| Key | Type | Default |
|---|---|---|
| `predictionsEnabled` | boolean | `false` |
| `suggestionCount` | integer | `1`, clamped to 1–3 |
| `suggestionControls` | boolean | `false` |
| `suggestionRegenerate` | boolean | `false` |
| `predictionModelKey` | string | `""` (the session model) |
| `predictionThinkingLevel` | string | `""` (the model default) |
| `predictionPrompt` | string | the built-in next-message instruction |
| `promptEnhancementEnabled` | boolean | `false` |
| `enhancementModelKey` | string | `""` (follow the session model) |
| `enhancementThinkingLevel` | string | `""` (the model default) |
| `enhancementPrompt` | string | the built-in rewrite instruction |
| `titlesEnabled` | boolean | `true` |
| `titleModelKey` | string | `""` (the session model) |
| `titleThinkingLevel` | string | `""` (the model default) |
| `titlePrompt` | string | the built-in title instruction |
| `recentModelKey` | string | `""` (written by the plugin: the last session's model) |
| `titleMaxChars` | number | `48`, clamped to 16–80 |

## Permissions

| Permission | Why |
|---|---|
| `ui.panel` | The settings window |
| `composer.transform` | The **Enhance prompt** action |
| `composer.suggest` | Offer suggestions and opt into host-rendered controls (medium risk) |
| `session.read.all` | Read any live session (ADR 0339): the conversation's model, and the tail a suggestion is written from |
| `agent.complete` | The suggestion, enhancement, titles, and the model test |
| `session.autoTitle` | The bounded first-turn excerpt a title is written from, and the compare-and-set title write |

`session.read.all`, `agent.complete` and `session.autoTitle` are high risk and
each requires an explicit grant; `composer.suggest` is medium risk and is
confirmed at install, because a suggestion can put text into a draft the user
may send. Bounded enhancement inputs are sent to the corresponding model.

`session.read.all` is a separate grant from `session.read.own` and never widens
it: an existing install keeps exactly the reach it was reviewed for. The plugin
declares `.all` because the conversations it reads are the ones the user started
in the app, which no plugin imports — under `.own` the read is refused and the
suggestion silently produces nothing.

`engines.piDesktop` is `>=0.25.0-beta.2`, the host this build was checked
against: that host carries `session.read.all`. An older host rejects the
manifest instead of installing a plugin whose permission it does not know.

## Development

Use the existing Pi Workspace development environment for React, esbuild and
Electron. `PI_DESKTOP_ROOT` below denotes that checkout's path; the plugin does
not include a second dependency installation.

```bash
node build.mjs              # copy the stylesheet, bundle the settings window
node --test --test-timeout=60000 scripts/build-css.mjs # stylesheet pipeline
node "$PI_DESKTOP_ROOT/packages/plugin-devkit/dist/cli.js" check .
```

Pi Workspace installs plugins without compiling anything, so `views/index.html` is
committed build output and the plugin ships no renderer module at all: its only
renderer surface (the changed-files card) moved into the host. React is bundled
into the settings page because that page is standalone.

Changing a manifest permission does not take effect through hot reload: the host
stops the reload of a development plugin whose permission set widened, so the
process keeps running the previous `main.js` while the settings window is
already the new page. Load the plugin folder again after such a change. The
window detects that mismatch itself — `state()` carries `apiVersion`, and a page
that sees a lower number (or a write that comes back without the keys it just
sent) shows a reload banner and locks its controls instead of flipping a switch
back with no explanation.

The build inlines the local stylesheet and bundled script without external resources.


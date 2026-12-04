import type { ChangelogEntry } from "./changelog.js";

export const enEntries: ChangelogEntry[] = [
  {
    version: "0.22.10",
    date: "2026-12-04",
    highlights: [
      "A turn that fans out to sub-agents no longer freezes the window. Tool runs and the reads the desktop needs to stay usable — opening a session, appending a message, changing a setting — shared one budget of 32 requests, so a busy tool path could refuse all of them and messages stopped reaching the database. They now have separate budgets.",
    ],
  },
  {
    version: "0.22.9",
    date: "2026-12-04",
    highlights: [
      "Smart mode supervises every turn again: the strong half opens the turn, decides how much work the request is, dispatches it to the worker in packages with `Task`, and judges each report before the next one starts. Handing a whole turn to the cheap half used to be the default, which answered the turn end to end with nobody scoping or judging it; that is now opt-in in Settings.",
    ],
  },
  {
    version: "0.22.8",
    date: "2026-12-04",
    highlights: [
      "Every finished reply now carries one short label saying which half of the smart pair answered it — main or sub — and the label appears the moment the turn ends, without reopening the conversation. A delegation row shows the model its delegate ran on.",
    ],
  },
  {
    version: "0.22.7",
    date: "2026-12-04",
    highlights: [
      "Smart mode's strong half now delegates instead of doing the work itself: the pair's worker model is registered as a delegation target even when it is not in your subagent list, so an orchestrating turn hands its mechanical steps to the cheap half and reads the report. Each reply also shows the model that actually produced it, so a turn served by the worker half no longer reads as if the strong half wrote it.",
    ],
  },
  {
    version: "0.22.6",
    date: "2026-12-03",
    highlights: [
      "Every session state now shows on the row in front of its title: a run paused on your plan approval, prompts waiting behind the current turn, and a turn a quit cut off each get their own mark. A stopped turn no longer reads as a failure, and a row whose turn finished in another window stops spinning.",
    ],
  },
  {
    version: "0.22.5",
    date: "2026-12-03",
    highlights: [
      "The git change counts under the composer now belong to the project rather than to one conversation: every session of the same checkout shows one shared figure, and switching sessions shows the last known counts at once instead of blanking the row while git is re-read.",
    ],
  },
  {
    version: "0.22.4",
    date: "2026-12-03",
    highlights: [
      "Smart mode now runs the pair set in Settings, not a copy frozen into the conversation: a session that still names an older main or sub model adopts the configured pair on its next turn and keeps it.",
    ],
  },
  {
    version: "0.22.3",
    date: "2026-12-03",
    highlights: [
      "WorkBuddy no longer fails with a transport error at startup: the gateway keeps its loopback port, a slow model list is re-read instead of restarting the process, and a turn waits for the gateway before it dials it.",
    ],
  },
  {
    version: "0.22.2",
    date: "2026-12-02",
    highlights: [
      "Changes made during a turn now read as one row per file that opens into an inline numbered diff, with unchanged stretches folded and counted, instead of a separate process panel.",
    ],
  },
  {
    version: "0.22.0",
    date: "2026-11-30",
    highlights: [
      "Run a conversation on a model pair in smart mode: simple turns start on the cheap model and the strong one supervises and orchestrates when the turn gets real.",
      "Memory now supersedes a stale entry instead of letting two versions of the same fact live side by side.",
      "Code changes read at a glance: the file viewer renders common languages with grammars, diffs render as diffs, and markdown opens pre-rendered.",
      "Usage is visible: every request is timed, delegated work counts toward the session total, and per-provider and per-model spend is summarized in the panel.",
      "Long sessions stay healthy: compaction is sized to the model window, truncated responses are retried, and a session resumes from the checkpoint it compacted.",
      "The sidecar review no longer reports false cut-stream failures, the AutoTest surface runs as a first-class window surface, and packaging refuses a kernel binary older than the sources.",
    ],
  },
  {
    version: "0.21.0",
    date: "2026-11-13",
    highlights: [
      "Projects, sessions, plugins, models, and scheduled tasks live in one desktop app instead of separate tools.",
      "Choose Agent, Plan, or Goal per session; a permission layer decides every tool call before it runs.",
      "Delegate to five built-in subagents: explorer, code reviewer, test runner, fixer, and UI designer, each with its own context.",
      "Connect any OpenAI-compatible endpoint or a local model runtime, and switch models inside a running session.",
      "Extend the desktop itself with plugins: commands, panels, floating widgets, work-panel views, agent tools, themes, MCP servers, and background services.",
      "Keep data on this machine: sessions, logs, and credentials stay local, and the app sends no telemetry.",
      "Review changes in the diff panel, follow background commands, and reopen any file a session touched from the artifacts list.",
      "Run scheduled agent tasks while the app is open, and render interactive cards directly inside a conversation.",
    ],
  },
];

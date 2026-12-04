/** Shared public types grouped by the owning application domain. */
import type { CommandShellId } from "../command-shells.js";
import type { KeybindingOverrides } from "../keyboard-shortcuts.js";
import type { NetworkProxySettings } from "../network-proxy.js";
import type { NetworkPolicySettings } from "../network-policy.js";
import type { ContextCompactionSettings } from "./sessions.js";
import type { Mode } from "./common.js";
import type { GlobalPermissionMode } from "./permissions.js";
import type { PluginMarketSource } from "./plugins.js";
import type { ThinkingLevel } from "./models.js";
import type { UpdatePreference } from "./platform.js";

export type ThemePreference = "system" | "light" | "dark" | `plugin:${string}`;

/**
 * What a TypeSafe key check answered.
 *
 * `ok` means the classifier answered this key at its own address. A refusal
 * carries the HTTP `status` and `message` when TypeSafe sent one; `message` is
 * provider text with the key already redacted.
 */
export type JevKeyCheckResult = {
  ok: boolean;
  status?: number;
  message?: string;
};

/**
 * What closing the main window does on Windows/Linux. macOS keeps the native
 * Dock lifecycle and never consults this preference.
 * - `ask`: transient unset state — the first close prompts once; after a
 *   choice is made it is remembered permanently and cannot be reverted
 * - `tray`: hide to the system tray; the app keeps running in the background
 * - `quit`: close the window and exit the app (legacy behavior)
 */
export type CloseBehavior = "ask" | "tray" | "quit";

export type TranscriptDisplayMode = "flat" | "command-first" | "fully-folded";

/**
 * Preferences for the user-supplied boot animation (D679 / ADR 0338).
 *
 * The file itself is never named here — it is discovered in
 * `<dataDir>/startup/` — so these are only the two choices discovery cannot
 * make: whether to play what it found, and whether a fast boot may cut the
 * playback short.
 */
export type StartupAnimationSettings = {
  /** `false` ignores a present file. Absent means play it. */
  enabled?: boolean;
  /**
   * End the animation as soon as the shell has its initial state, instead of
   * letting the video reach its last frame. Absent and `false` play it out,
   * which is the shipped behavior.
   */
  skipWhenReady?: boolean;
};

export type AppSettings = {
  imageGeneration?: import("../image-generation.js").ImageGenerationBinding | null;
  /** All models marked for image generation; absent falls back to imageGeneration. */
  imageGenerationModels?: import("../image-generation.js").ImageGenerationBinding[] | null;
  defaultProviderId?: string;
  defaultModelId?: string;
  /** Per-install update behavior; absent uses the package's safe default. */
  updatePreference?: UpdatePreference;
  /** Last manually announced release; kept local to avoid repeating notices. */
  lastNotifiedUpdateVersion?: string;
  defaultMode: Mode;
  /**
   * Budget a new builtin Goal run starts with. Absent or null keeps the
   * builtin default (20 turns, unlimited tokens); a null field is unlimited.
   * A running run keeps its own budget.
   */
  goalBudget?: import("./mode-runs.js").ModeRunBudget | null;
  /**
   * Keep retryable provider/network failures retrying until the request succeeds.
   * Absent and false use the bounded ten-retry policy.
   */
  infiniteProviderRetry?: boolean;
  /**
   * Rules matched against the assistant text while it streams (ADR 0400).
   * A match aborts the turn, injects the rule message and retries it, so the
   * rule costs nothing on the turns that behave. Absent means no rules.
   */
  streamRules?: StreamRuleSetting[];
  /**
   * How the background supervisor runs (ADR 0435, ADR 0417).
   *
   * `off` never feeds it an event; `observe` records what it would have done and
   * dispatches nothing; `active` may start a provisional worker. Absent means
   * `off`, so an installation that never touched the setting pays nothing for a
   * feature it did not ask for.
   */
  supervisor?: import("../supervisor.js").SupervisorMode;
  /**
   * The written rules the supervisor may act on (ADR 0439). Absent means the
   * default `desktop:*`; an explicitly emptied list means no rule may act, which is
   * how a deployment narrows authority without switching the supervisor off.
   */
  supervisorRules?: string[];
  /** People whose requests count. Absent or empty means anyone. */
  supervisorActors?: string[];
  /** How many workers may run at once (1–64). Absent means the default. */
  supervisorMaxWorkers?: number;
  /**
   * Whether the supervisor's watchdog runs on the app's clock (ADR 0440). Absent
   * means on; off means the app behaves as if the watchdog did not exist.
   */
  supervisorWatchdog?: boolean;
  /** Allow Agent mode to call TypeSafe Jev for explicit structured classifications. */
  jevEnabled?: boolean;
  /**
   * How the agent writes (ADR 0418): `default`, `concise` or `explanatory`.
   *
   * A style is one paragraph appended to the composed system prompt, next to the
   * user's own `APPEND_SYSTEM.md`. It changes how an answer reads and nothing
   * else — no style grants a tool, relaxes approval, or touches the output
   * protocol. Absent means `default`.
   */
  outputStyle?: import("../output-styles.js").OutputStyleId;
  /**
   * Run the project's own formatter after the agent writes or edits a file
   * (ADR 0421). Absent means on: a repository that configures a formatter means it.
   * Only files the project has a formatter for are touched, and a formatter that
   * fails never fails the write.
   */
  formatAfterEdit?: boolean;
  /**
   * Let a reviewer decide the tool calls the approval rules leave at `ask`
   * (ADR 0415).
   *
   * The reviewer is one bounded request — eight seconds, tens of tokens — on the
   * session's own provider and model. Only a clear `allow` runs the call; a
   * timeout, an error, a garbled answer, or a `hardline` call all leave the ask a
   * person turns into a prompt. Absent means off.
   */
  reviewApprovals?: boolean;
  /** Prevent idle system sleep while this desktop app runs; off when absent. */
  keepAwakeWhileRunning?: boolean;
  /** Enable scheduled task UI, tools and new runs. Absent means enabled. */
  scheduledTasksEnabled?: boolean;
  /**
   * Model the self-improvement review runs on. Absent or empty follows the
   * session's own model, which is the default because a review is a background
   * convenience.
   *
   * It exists because the review is a second completion after every qualifying
   * turn: on an expensive model that is a visible bill, and judging a finished
   * session rarely needs the strongest model in the account.
   */
  skillReviewModelId?: string | null;
  /**
   * Provider the review runs on. Absent or empty uses the provider this
   * conversation runs on, which is the safe default: another provider needs its
   * own credential resolved, and a review is not worth a misconfigured launch.
   *
   * Only set together with {@link skillReviewModelId} — a provider without a model
   * would send the review to whatever model that provider defaults to.
   */
  skillReviewProviderId?: string | null;
  /** Turn the automatic review off entirely. Absent means enabled. */
  skillReviewAfterTurn?: boolean;
  /**
   * Smart mode (ADR smart-mode): the model pair the "smart" composer entry turns
   * a chat into. One pair is app-wide; a session stores a snapshot of it, so
   * editing these later never rewrites a conversation that already ran.
   *
   * All four are read together: a pair with a missing half is no pair, and the
   * composer entry stays hidden rather than billing a model nobody chose.
   */
  smartModeMainProviderId?: string | null;
  smartModeMainModelId?: string | null;
  smartModeSubProviderId?: string | null;
  smartModeSubModelId?: string | null;
  /**
   * Route whole mechanical turns to the cheap half. Absent means on; turning it
   * off keeps delegation routing only, which is the conservative setting.
   */
  smartModeTurnRouting?: boolean;
  /** Let a `Task` that names no model run on the cheap half. Absent means on. */
  smartModeDelegateToSub?: boolean;
  /** Configured command shell for the agent Bash protocol tool. */
  defaultCommandShell?: CommandShellId;
  /**
   * Interpreter the user picked in Settings → System → Python.
   *
   * Empty or absent means "choose for me": the resolver prefers a venv the user
   * keeps beside the data directory, then a CPython on `PATH` that already has the
   * document libraries, and only then the tree this build ships. A path here is
   * honoured as given, even when that interpreter lacks libraries — the user said
   * which one to run, and the card that set it shows what it is missing.
   */
  pythonInterpreterPath?: string;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementCustomTemplate?: boolean;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementUserTemplate?: string;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementProviderId?: string;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementModelId?: string;
  /** @deprecated Retained for one-time migration into pi.prompt-enhancement. */
  promptEnhancementThinkingLevel?: ThinkingLevel;
  defaultPermissionMode?: GlobalPermissionMode;
  theme: ThemePreference;
  /**
   * macOS only: keep the native `sidebar` vibrancy material behind a
   * transparent window surface. This is the shipped look, so absent and `true`
   * both mean translucent; `false` paints an opaque surface, which keeps the
   * window out of WindowServer's per-frame recomposition path (#1064) at the
   * cost of the desktop blur. Other platforms ignore it. Electron fixes
   * `transparent` when the window is created, so a change applies on the next
   * launch.
   */
  macosWindowTranslucency?: boolean;
  /**
   * User-supplied boot animation played from `<dataDir>/startup/` (D679).
   *
   * Absent means the feature is on but dormant: with no file in that directory
   * the boot surface stays the brand splash, which is why no field here has to
   * be written for an existing installation to behave as it always did.
   */
  startupAnimation?: StartupAnimationSettings;
  /** UI language; `auto` (and absent) follows the OS locale. */
  language?: "auto" | "en" | "zh-CN" | "zh-TW" | "tr" | "de" | "es" | "fr" | "ko" | "pt-BR";
  /**
   * Global UI font stack (CSS `font-family` value). Absent means the built-in
   * token stack; bundled open-source families and installed system families
   * are offered by the settings picker.
   */
  fontFamily?: string;
  /**
   * Global UI type scale (D343). `1` is the product `--text-*` ramp.
   * Absent means 1. Range 0.8–1.5 in 0.025 steps. Window zoom is independent.
   */
  fontScale?: number;
  /**
   * Show model reasoning in the transcript. Off keeps the live thinking
   * indicator visible and hides completed reasoning rows and excerpts; absent
   * falls back to the legacy `thinkingDisplayMode`. This is a presentation
   * preference only: it never changes model thinking levels, stored reasoning,
   * export, or execution, and it does not control turn-process folding.
   */
  showThinking?: boolean;
  /**
   * How the assistant turn's process is grouped in the transcript.
   *
   * - `flat`: one outer process disclosure, no nested activity groups.
   * - `command-first`: run rows stay standalone; other activity groups.
   * - `fully-folded`: the v0.20.0 layout; run rows join activity groups.
   *
   * Absent means `fully-folded`, preserving the released transcript layout.
   * This is presentation only and never changes tool execution or stored data.
   */
  transcriptDisplayMode?: TranscriptDisplayMode;
  /**
   * Fold a settled activity group by default (issue #2094).
   *
   * `false` keeps every settled group open; absent and `true` fold them, so a
   * completed turn expands to a compact list of what the agent did. There is no
   * other tier: the old "groups of up to four rows stay open" rule is gone,
   * because a switch labelled auto-collapse must not still collapse something.
   */
  autoCollapseSettledGroups?: boolean;
  /**
   * Fold reasoning that is no longer being generated (issue #2094).
   *
   * Only meaningful while `showThinking` renders reasoning rows. `false` keeps
   * every rendered Thinking row open; absent and `true` fold all of them except
   * the row the live turn is still streaming.
   */
  autoCollapseThinking?: boolean;
  /**
   * @deprecated Replaced by `transcriptDisplayMode`. Retained for persisted
   * settings and older clients; current rendering no longer reads it.
   */
  keepCommandsExpanded?: boolean;
  /**
   * @deprecated Retained for persisted-settings compatibility. New writes use
   * `showThinking`; this field is read only as a fallback when `showThinking`
   * is absent. An explicit `compact` hides reasoning; `detailed`, an unknown
   * value, or an absent field shows it.
   */
  thinkingDisplayMode?: "detailed" | "compact";
  /**
   * @deprecated Unreleased D343 px field. Reads migrate into `fontScale`
   * as `px / 14`; new writes persist `fontScale` instead.
   */
  fontSize?: number;
  enterToSend: boolean;
  /** Text length above which a plain-text paste becomes a session file reference. */
  largePasteThreshold?: number;
  /**
   * ADR 0434: what a tool call may reach. `off` runs it with this process' full
   * capabilities behind policy only; `container` puts it inside the OS sandbox and
   * refuses the call when that cannot be established; `restricted` is the documented
   * weaker fallback and is refused today because it is not implemented.
   */
  toolSandbox?: "off" | "container" | "restricted";
  /**
   * @deprecated No longer read. Compaction derives its budgets from the model
   * window instead of exposing knobs; persisted values are ignored so a
   * session disabled long ago is not stuck without a switch to re-enable it.
   */
  contextCompaction?: ContextCompactionSettings;
  /** User overrides for the shared application shortcut map. */
  keybindings?: KeybindingOverrides;
  /** Unlocks the devtools console (settings button, F12, macOS View menu). */
  developerMode?: boolean;
  /** @deprecated Retained for persisted settings compatibility; the marketplace always uses the official source. */
  pluginMarketSource?: PluginMarketSource;
  /** @deprecated Retained for persisted settings compatibility and ignored by the marketplace. */
  pluginMarketCustomUrl?: string;
  /**
   * Outbound proxy for app-owned HTTP (D340). Absent means System: Chromium
   * follows the OS proxy; Node sidecar traffic stays direct unless Custom
   * is set. See `network-proxy.ts`.
   */
  networkProxy?: NetworkProxySettings;
  /**
   * Trust policy for the network endpoints the user enters themselves: how a
   * user-supplied model base URL, MCP server, or market source is judged.
   * Absent means the defaults in `network-policy.ts`.
   */
  networkPolicy?: NetworkPolicySettings;
  /**
   * Preferred destination when clicking HTTP/HTTPS links in chat messages.
   * `workpanel`: Preview in the Work Panel browser tab (default).
   * `external`: Open directly in the system's default web browser.
   */
  linkOpenTarget?: LinkOpenTarget;
  /**
   * Which context figure the composer ring and its summary lead with (D398).
   * `remaining` (default, absent) counts down from 100%; `used` counts up.
   * Color thresholds always follow remaining capacity, so the warning state
   * does not change meaning with this preference.
   */
  contextUsageDisplay?: ContextUsageDisplay;
  /**
   * Preferred centered chat band width in CSS px (D439). Absent means 760.
   * The live band is `min(available pane, this value)` so a squeezed sidebar
   * or work panel compresses without rewriting the preference.
   */
  chatContentMaxWidth?: number;
  /**
   * Opt-in smooth streaming display (D152 amendment). When enabled, incoming
   * stream chunks are released character-by-character through a
   * requestAnimationFrame loop instead of appearing as whole blocks.
   * Absent and true enable smooth rendering; false disables it. Automatically
   * disabled when the system prefers reduced motion.
   */
  smoothStreaming?: boolean;
  /**
   * Resume the turns a quit or a crash left running, once the window is up.
   * Absent resumes them after a ten-second countdown, one turn at a time; false
   * leaves those turns as interrupted history for the user to reopen by hand.
   */
  resumeInterruptedTurnsOnStart?: boolean;
  /**
   * Show the background skill review in the transcript after a turn (ADR 0377).
   * Absent turns it on: the review runs either way, so its result is the only
   * sign it exists. Off keeps the review running and only hides its row.
   */
  skillReviewVisible?: boolean;
  /**
   * Let the app run the skill maintenance pass on its own (ADR 0395). Absent
   * and true allow it; the pass then runs at most once a day, only while no
   * session is running a turn, and moves agent-written idle skills into
   * `<skills>/.archive/`. Off keeps the pass manual: the settings page still
   * offers its own archive button.
   */
  curateAutomatically?: boolean;
  /**
   * Render inline interactive visualizations in the transcript (ADR
   * `gen-ui-inline-visualization`). Absent and false keep the feature off: the
   * system prompt carries no visualization directory, the
   * `pi-desktop/visualize` skill is withheld from the catalog and the `/` menu,
   * and an existing `::visualize` reference line is hidden without loading a
   * card. `true` opts in for local sessions; remote-host sessions stay without
   * it because their tools write on the remote machine.
   */
  inlineVisualizations?: boolean;
  /**
   * Prevent the display from sleeping while the app is running. Uses
   * Electron's `powerSaveBlocker` with `prevent-display-sleep` on all
   * platforms. Absent and false mean the system manages sleep normally.
   */
  preventScreenSleep?: boolean;
  /**
   * Sidebar project "running" affordances. The master switch gates both
   * sub-switches; absent means enabled — the renderer normalizes
   * `!== false` to on, so a fresh install shows the running badge and rail
   * until the user turns them off (#1749).
   */
  sidebarRunningIndicators?: boolean;
  /** Count badge beside a project name. On unless explicitly disabled. */
  sidebarRunningBadge?: boolean;
  /** Activity rail down the project group. On unless explicitly disabled. */
  sidebarRunningRail?: boolean;
  /**
   * Last-reply date shown at the right edge of session rows. Absent means
   * disabled, so a fresh install shows a clean sidebar until the user opts in.
   */
  sidebarSessionTime?: boolean;
  /**
   * Opt-in radial context menu for the empty transcript background. Absent
   * keeps the vertical menu; see `RadialMenuPreferences` for the direction
   * defaults.
   */
  radialMenu?: RadialMenuPreferences;
  onboardingDismissed: boolean;
};

/**
 * One stream rule as the user configures it.
 *
 * `pattern` is a regular expression source matched against the assistant text of
 * the current attempt; a match aborts the turn and injects `message` before the
 * retry. Validation happens where the value is stored, so a rule that reaches the
 * runtime is known to compile.
 */
export type StreamRuleSetting = {
  /** Stable id; also the key that activation counts are reported under. */
  id: string;
  /** Short name shown in the session log when the rule fires. */
  name: string;
  /** Regular expression source. */
  pattern: string;
  /** `i`, `m`, `s`, `u` or `g`; omitted means no flags. */
  flags?: string;
  /** Injected as a reminder when the rule fires. */
  message: string;
  /** Activations allowed inside one turn; defaults to 1. */
  maxPerTurn?: number;
  /** A disabled rule stays configured and never matches. */
  enabled?: boolean;
};

export type ChineseVariant = "simplified" | "traditional-taiwan" | "traditional-hong-kong";

export type LinkOpenTarget = "workpanel" | "external";

export type ContextUsageDisplay = "remaining" | "used";

/**
 * One action the transcript background radial menu can place on a direction.
 * `none` leaves that direction empty, so a ring can carry fewer than four
 * actions without inventing a fifth one.
 */
export type RadialMenuAction =
  | "copy-conversation"
  | "select-conversation"
  | "copy-last-answer"
  | "scroll-top"
  | "scroll-bottom"
  | "open-browser"
  | "open-work-panel"
  | "open-project-folder"
  | "none";

export type RadialMenuDirection = "up" | "right" | "down" | "left";

/**
 * Per-direction placement for the transcript background radial menu.
 * Absent fields fall back to the released defaults; `enabled` is opt-in, so an
 * absent object keeps the vertical context menu every existing build ships.
 */
export type RadialMenuPreferences = {
  enabled?: boolean;
  up?: RadialMenuAction;
  right?: RadialMenuAction;
  down?: RadialMenuAction;
  left?: RadialMenuAction;
};

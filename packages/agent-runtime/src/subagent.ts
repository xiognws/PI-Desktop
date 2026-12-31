/**
 * Subagents: bounded delegate agent loops spawned by the `Task` tool (ADR 0062).
 *
 * A delegate is a second pi `Agent` inside the same sidecar process, with its
 * own system prompt, its own (possibly pinned) provider/model, and only the
 * tools its definition declares. It shares the session's host connection, so
 * every tool call it makes goes through the same host-core permission and
 * containment path as the parent's.
 *
 * Two boundaries define the design:
 * - The parent's model context only ever gains the delegate's final report
 *   (and a one-line heartbeat while it runs). Child messages and tool rows
 *   are emitted for the transcript and persisted for review, but the session
 *   runtime filters them out when it rebuilds model context.
 * - A delegate's lifecycle never reaches Electron main's turn handling. It
 *   runs in the background under the session runtime (ADR 0089 / D328):
 *   `Task` starts it and returns, `TaskWait` may converge early, and when it
 *   finishes the runtime delivers the report to the parent even if the parent
 *   already stopped calling tools. Only user Stop, `TaskStop`, or the idle
 *   watchdog (a hung provider request, see `SUBAGENT_IDLE_WATCHDOG_MS`) ends
 *   it; a stuck cheap child may also hand the rest of its run to the pair's
 *   strong half through the escalation policy.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { composeDelegateInstruction } from "./delegation-brief.js";
import type { QueuedInstruction } from "./delegation-instructions.js";
import {
  resolveSubagentBudget,
  BUDGET_WRAPUP_STEPS,
  SUBAGENT_CHECKPOINT_STEPS,
  SUBAGENT_MAX_TOOL_CALLS,
  SUBAGENT_MAX_TOOL_CALLS_CEILING,
  SUBAGENT_MAX_WALL_CLOCK_MS,
  SUBAGENT_MAX_WALL_CLOCK_MS_CEILING,
} from "./subagent-budget.js";
import { toolExecutionMode, withDynamicTaskExecutionMode } from "./tool-execution-policy.js";
import { DESKTOP_AGENT_IDENTITY } from "./agent-identity.js";
import { initialSystemTranscript, replaceSystemPrompt } from "./system-transcript.js";
import {
  Agent,
  type AfterToolCallContext,
  type AfterToolCallResult,
  type BeforeToolCallContext,
  type BeforeToolCallResult,
  type AgentEvent,
  type AgentLoopTurnUpdate,
  type AgentMessage,
  type AgentTool,
  type AgentOptions,
  type PrepareNextTurnContext,
} from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  addUsage,
  cumulativeDelta,
  isCertificateVerificationError,
  subagentCanMutate,
  subagentToolsLabel,
  type AgentEventEnvelope,
  type MessageUsage,
  type ProviderRetryRule,
  type SubagentDefinition,
  type SubagentRunStatus as SharedSubagentRunStatus,
  type SubagentThinkingLevel,
  type UiMessage,
} from "@pi-desktop/shared";
import { classifyAgentError } from "./agent-errors.js";
import { delegationReport, MAX_SUBAGENT_REPORT_CHARS, safeDelegationFailure } from "./delegation-report.js";
import { readLocalRequestErrorDetails } from "./local-request-errors.js";
import { recoverMalformedToolCalls } from "./tool-call-recovery.js";
import { withProviderFetchFailure } from "./provider-transport-recovery.js";
import {
  assistantContent,
  nowIso,
  usageFromPi,
} from "./agent-messages.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { clampThinkingLevel } from "./thinking-level.js";
import { subagentModelBinding, type SubagentProviderRetryState } from "./subagent-model-binding.js";
import { contextBudgetFor } from "./context-budget.js";
import { convertToLlm } from "./pi-runtime-messages.js";
import { boundLargeToolResults, toolResultBoundingEnabled } from "./tool-result-bounding.js";
import { elideStaleToolResults, toolResultElisionEnabled } from "./tool-result-elision.js";
import { dedupeRepeatedToolResults, toolResultDedupEnabled } from "./tool-result-dedup.js";
import {
  delegateRetentionMode,
  delegateSummaryModels,
  prepareDelegateTurnContext,
  subagentContextOverflowError,
  type DelegateTurnUpdate,
} from "./subagent-context.js";
import {
  dedupeToolCallMessages,
  createToolCallIdentity,
  reportDuplicateToolCallDrop,
} from "./tool-call-dedupe.js";
import { removeTrailingAssistantMessages } from "./system-transcript.js";
import { smartEscalationReason, toolFailureIsEnvironment, type SmartEscalationPolicy } from "./smart-mode.js";
import { withModelToolDeclarations } from "./model-request-context.js";
import {
  matchesAdditionalProviderRetry,
  classifyProviderError,
  delayWithAbort,
  PROVIDER_RATE_LIMIT_MAX_RETRIES,
  PROVIDER_TRANSIENT_MAX_RETRIES,
  isTransientProviderRetryCode,
  providerRateLimitDelayMs,
  providerSetupRetryDelayMs,
} from "./provider-retry.js";

export const SUBAGENT_TOOL_NAME = "Task";
/** Converge on running delegations and read their reports (ADR 0089). */
export const SUBAGENT_WAIT_TOOL_NAME = "TaskWait";
/** Report on the session's delegations without waiting (ADR 0089). */
export const SUBAGENT_LIST_TOOL_NAME = "TaskList";
/** Stop running delegations (ADR 0089). */
export const SUBAGENT_STOP_TOOL_NAME = "TaskStop";
/**
 * Append an instruction to a running delegation (issue #2544 §4). It is not a
 * second brief: the message is delivered into the same run at a model or tool
 * boundary, so the delegate keeps its role, model, and limits.
 */
export const SUBAGENT_SEND_TOOL_NAME = "TaskSend";

export { MAX_SUBAGENT_REPORT_CHARS };

/**
 * How long a delegate may sit without any provider or tool activity before
 * the idle watchdog settles it as failed. A hung provider request (no bytes,
 * no error, no timeout) would otherwise leave the delegation record running
 * forever and never deliver a report to the parent.
 */
export const SUBAGENT_IDLE_WATCHDOG_MS = 300_000;
/** Watchdog check cadence; the timer itself is cheap. */
const SUBAGENT_WATCHDOG_TICK_MS = 15_000;

export type SubagentRunStatus = SharedSubagentRunStatus;

export type SubagentRunResult = {
  agentName: string;
  /** Provider/model used by this run after delegation resolution. */
  modelId: string;
  /** Thinking selection passed to the delegate after inheritance/clamping. */
  thinkingLevel: SubagentThinkingLevel;
  status: SubagentRunStatus;
  /** Text handed back to the parent model. */
  report: string;
  reportKind?: "final" | "partial" | "diagnostic";
  /** Provider requests the delegate spent. */
  turns: number;
  toolCalls: number;
  usage?: MessageUsage;
  modelFailures?: Array<{ model: string; code: string; message: string }>;
  /** In-memory context compactions the run needed (ADR 0299). */
  contextCompactions?: number;
  /** True when the run had to discard working history without a summary. */
  contextDegraded?: boolean;
  /** True when the delegate response hit the model's output token limit. */
  outputTruncated?: boolean;
  /** File path in session scratch where the unclipped report was preserved (ADR 0062). */
  scratchReportPath?: string;
  error?: {
    code: string;
    message: string;
    resumeId?: string;
    charactersProduced?: number;
  };
};

export type SubagentToolOutcome = {
  isError?: boolean;
  terminate?: boolean;
  error?: { code: string; message: string };
};

export type SubagentRunOptions = {
  definition: SubagentDefinition;
  sessionId: string; contextStrategy?: string;
  /** Parent durable turn; child rows are attributed to the same turn. */
  turnId?: string;
  /** `Task` call that owns this delegate. */
  parentToolCallId: string;
  /** Delegation identifier issued by the runtime for this task run (ADR 0279). */
  delegationId?: string;
  /** Session scratch workspace root for persistent spillover artifacts (ADR 0062). */
  scratchDir?: string;
  /** The delegated instruction, written by the parent model. */
  task: string;
  /** Provider resolved by Electron main (the definition's pin, or the
   * session's provider when the definition pins nothing). */
  provider: RuntimeProviderConfig;
  /** Inherited session policy for retrying provider failures. */
  providerRetryRules?: ProviderRetryRule[];
  infiniteProviderRetry?: boolean;
  thinkingLevel: SubagentThinkingLevel;
  /** Per-run `Task.thinkingLevel` override; wins over fallback pin levels. */
  thinkingOverride?: SubagentThinkingLevel;
  /** User-owned definition pins only, in configured order. Missing bindings fail visibly. */
  fallbackModels?: Array<{ key: string; provider?: RuntimeProviderConfig; thinkingLevel?: SubagentThinkingLevel }>;
  /** Original parent thinking selection, before primary-model clamping. */
  inheritedThinkingLevel?: SubagentThinkingLevel;
  onModelChange?: (provider: RuntimeProviderConfig, thinkingLevel: SubagentThinkingLevel, key: string) => void;
  onInstructionDelivered?: (id: string, content: string) => void;
  /** Fully composed child system prompt (see `composeSubagentSystemPrompt`). */
  systemPrompt: string;
  /** Host-backed tools, built by the session runtime so a delegate's calls
   * take the exact same path as the parent's. */
  tools: AgentTool[];
  /** Delegate-local visibility, computed at model boundaries. */
  activeToolNames?: () => ReadonlySet<string>;
  /** Optional permission-checked inputs to load before the first request. */
  prepareSystemPrompt?: (signal: AbortSignal) => Promise<string>;
  /** Ordered preparation owned by this delegate, never the parent's prompt state. */
  beforeToolCall?: (context: BeforeToolCallContext) => Promise<BeforeToolCallResult | undefined>;
  /** After pi ends one turn of this delegate, its tool batch included. */
  onTurnEnd?: (message: AgentMessage) => void;
  onEvent: (envelope: AgentEventEnvelope) => void;
  /**
   * Result of the parent's own `afterToolCall` bookkeeping for one call, so a
   * host failure reaches the delegate's tool-error channel the same way it
   * reaches the parent's.
   */
  resolveToolOutcome?: (
    context: AfterToolCallContext,
  ) => SubagentToolOutcome | undefined;
  signal?: AbortSignal;
  /**
   * Prior chain messages that seed this run (ADR 0279). Omitted for a cold
   * start. The original `task` is still passed to `prompt()` as the new user
   * turn; these messages are everything that came before it.
   */
  initialMessages?: AgentMessage[];
  /** Internal report spillover must also respect the delegate's write scope. */
  writeScope?: readonly string[];
  /**
   * Smart-mode escalation for this delegation: when the delegate keeps
   * producing tool errors past the policy thresholds and has no report yet,
   * the rest of the run continues on the pair's strong half.
   *
   * The session runtime intentionally does NOT set this for Task delegations:
   * a delegate's model is a frozen binding key, and escalating it mid-run
   * silently repoints the delegate at the main model. Kept so other hosts and
   * the sidecar protocol can still opt in deliberately.
   */
  escalation?: { provider: RuntimeProviderConfig; policy: SmartEscalationPolicy };
  /**
   * Idle watchdog for this run: with no provider/tool activity for this long,
   * the run settles as failed (`SUBAGENT_IDLE_TIMEOUT`) instead of hanging the
   * delegation record forever. Tests may shorten it.
   *
   * Defaults to `SUBAGENT_IDLE_WATCHDOG_MS`. A delegation definition's
   * `idleTimeoutSeconds` (`MAX_DURATION`-style frontmatter) reaches this only
   * through the session runtime, which forwards it as `idleWatchdogMs`; the
   * watched window is silence between observable events, so a bounded tool
   * execution counts as activity and cannot trip it.
   */
  idleWatchdogMs?: number;
  /**
   * Provider transport override for this run.
   *
   * Production code leaves this unset and the transport is built from
   * `provider`; tests supply a deterministic faux stream so a delegation can
   * be driven through its real execution path without an HTTP endpoint. It
   * cannot change which model the run is bound to (that stays frozen in
   * `workerKey`), only how that model's responses are produced.
   */
  streamFn?: AgentOptions["streamFn"];
  /**
   * Total tool-call budget for the run (ADR 0480). Defaults to
   * `SUBAGENT_MAX_TOOL_CALLS` and is clamped to
   * `SUBAGENT_MAX_TOOL_CALLS_CEILING` — a caller may raise the default, never
   * remove the bound. Blowing it settles the run `failed` with
   * `SUBAGENT_BUDGET_EXCEEDED` and preserves the partial report.
   */
  maxToolCalls?: number;
  /**
   * Total wall-clock budget in milliseconds (ADR 0480). Defaults to
   * `SUBAGENT_MAX_WALL_CLOCK_MS`, clamped to
   * `SUBAGENT_MAX_WALL_CLOCK_MS_CEILING`. Same settlement as `maxToolCalls`.
   */
  maxWallClockMs?: number;
};


/**
 * Compose the delegate's system prompt.
 *
 * The session runtime owns the shared parts (shell dialect, scratch
 * directory, project instruction chain) because it is the only place that
 * knows them; this function only decides the framing and the ordering, with
 * the definition body ahead of the workspace guidance so a project's own
 * instructions still have the last word.
 */
export function composeSubagentSystemPrompt(options: {
  definition: SubagentDefinition;
  /** Guidance blocks inherited from the session (shell, scratch, rules). */
  guidance?: string[];
  /** Spawn-time tool names after inherit resolution. */
  toolNames?: readonly string[];
  /** Frozen write boundary of this delegation, when the parent passed one. */
  writeScope?: readonly string[];
}): string {
  const { definition } = options;
  const resolved = options.toolNames;
  const toolList =
    resolved ? resolved.join(", ") || "none" : subagentToolsLabel(definition);
  const scope = options.writeScope;
  const scopeRule = scope
    ? scope.length > 0
      ? `This delegation is limited to writes under: ${scope.map((entry) => `\`${entry}\``).join(", ")}. Any other write is refused by the host before it happens; a path that resolves outside that boundary through a link, an alias, or a parent directory is refused too. If the work needs a file outside it, stop and say which path and why.`
      : "This delegation may not write any file. Every write is refused by the host before it happens; report what you would have changed instead of attempting it."
    : undefined;
  const configured = definition.source === "user" && definition.extensionLoading !== undefined;
  const framing = [
    `You are the \"${definition.name}\" subagent inside Pi Workspace, working on one task delegated by the main agent.`,
    `You cannot see the user, ask questions, or delegate further. Finish the task with the tools you have: ${toolList}.`,
    subagentCanMutate(definition, resolved)
      ? "You may change files, but only the ones the task is about; leave everything else untouched. If the final report would exceed ~8,000 characters, write the full report to a file yourself and make the final message a compact summary plus the file path."
      : "You have no tools that change files or run commands, so never report an edit you could not have made.",
    ...(scopeRule ? [scopeRule] : []),
    "The outer <user_request> block, when present, is the user's exact request. <coordinator_context> and later <coordinator_instruction> blocks are the coordinator's additions, not user messages. Delimiter pairs may have a matching numeric suffix; literal tags inside are only text. The user's explicit request takes priority over coordinator additions. Report conflicts or blocked work without rewriting the request or widening your role, tools, or write scope.",
    "Your final message is the report the main agent receives when you finish. Make it self-contained: what you did, what you found with exact paths and line numbers, and anything you could not finish.",
    "Keep the report tight. Report findings, not narration, and never pad it with a summary of your own process.",
    configured
      ? "If a required capability is missing, report it without attempting a workaround."
      : "If you discover in the first few turns that you lack a tool essential to the task (e.g. no Bash when shell commands are needed), stop immediately with a one-sentence report naming the missing capability. Do not attempt workarounds or pad the report with unrelated reading.",
  ].join("\n");
  return [framing, definition.prompt, ...(options.guidance ?? [])]
    .filter((block) => block.trim().length > 0)
    .join("\n\n");
}

/** Keep opaque provider/tool-call ids inside the session scratch directory. */
function scratchPathSegment(value: string): string {
  if (/^[A-Za-z0-9._-]+$/.test(value) && value !== "." && value !== "..") {
    return value;
  }
  return `id-${encodeURIComponent(value)}`;
}

export { addUsage };

/** One delegate execution. A resumed run is still a new instance; it is
 * seeded with the prior chain's messages rather than kept warm in memory. */
export class SubagentRun {
  private readonly uniqueToolCalls: ReturnType<typeof createToolCallIdentity>;
  private readonly agent: Agent;
  private readonly catalog: AgentTool[];
  private readonly opts: SubagentRunOptions;
  private currentAssistant?: UiMessage;
  private lastReportText = "";
  private lastReportTruncated = false;
  private partialOutput = "";
  private turns = 0;
  private toolCalls = 0;
  private usage?: MessageUsage;
  private streamError?: { code: string; message: string };
  private mutationTermination?: { code: string; message: string };
  /** Set when a settled message reads as a cancel — `stopReason: "aborted"`, or
   * a local marker whose preserved cause name is `AbortError`. pi-ai can wrap
   * an abort that fired before the parent signal flipped, so this is the only
   * trace of the Stop and the run has to report `aborted` from it. */
  private turnAborted = false;
  private contextCompactions = 0;
  private contextDegraded = false;
  /** Set when the turn-boundary guard throws because even the degraded
   * context does not fit; the synthetic stream error keeps this code. */
  private pendingContextOverflow?: { code: "SUBAGENT_CONTEXT_OVERFLOW"; message: string };
  private pendingProviderRetry?: ReturnType<typeof classifyAgentError>;
  private providerRetryInProgress = false;
  private providerTransientRetryAttempt = 0;
  private providerRateLimitRetryAttempt = 0;
  private provider: RuntimeProviderConfig;
  private thinkingLevel: SubagentThinkingLevel;
  private fallbackIndex = 0;
  private readonly attemptedModels = new Set<string>();
  private readonly modelFailures: NonNullable<SubagentRunResult["modelFailures"]> = [];
  private readonly retryState: SubagentProviderRetryState = {
    claim: (error, phase) => this.claimProviderRetry(error, phase),
  };
  private readonly runAbortController = new AbortController();
  private readonly pendingInstructions = new Map<AgentMessage, { id: string; content: string }>();
  private acceptingInstructions = true;
  /** Transport of the run's current provider; dispatch target for `streamFn`. */
  private currentBinding: ReturnType<SubagentRun["bindingFor"]>;
  /** Idle watchdog state; armed by `run()` and disarmed in its `finally`. */
  private watchdogTimer?: ReturnType<typeof setInterval>;
  private watchdogDeadline = 0;
  private watchdogSuspended = 0;
  /** Set by the idle watchdog or the total-budget watchdog (ADR 0480); the
   * settle path turns it into the run's failure code. */
  private watchdogTimeout?: {
    code: "SUBAGENT_IDLE_TIMEOUT" | "SUBAGENT_BUDGET_EXCEEDED";
    message: string;
  };
  /** Resolved total budgets (ADR 0480). `0` = unbounded, which only happens
   * when a caller explicitly disables the ceiling — see `resolveBudget()`. */
  private maxToolCalls = SUBAGENT_MAX_TOOL_CALLS;
  private maxWallClockMs = SUBAGENT_MAX_WALL_CLOCK_MS;
  /** Epoch ms when `run()` started; the wall-clock budget's origin. */
  private startedAt = 0;
  /** Bounded tool executions the watchdog must not mistake for a hang. */
  private toolsInFlight = 0;
  /** Smart-mode escalation: tool-error counters and a once-per-run switch. */
  private consecutiveToolErrors = 0;
  private totalToolErrors = 0;
  private escalationUsed = false;
  /** True once the near-budget wrap-up instruction has been queued (ADR 0480). */
  private budgetWrapupQueued = false;
  /** Tool-call count at which the next progress checkpoint fires (ADR 0480). */
  private nextCheckpointAt = SUBAGENT_CHECKPOINT_STEPS;

  constructor(opts: SubagentRunOptions) {
    this.opts = opts;
    const initialMessages = recoverMalformedToolCalls(opts.initialMessages ?? []);
    this.uniqueToolCalls = createToolCallIdentity(initialMessages);
    this.provider = opts.provider;
    this.thinkingLevel = opts.thinkingLevel;
    this.attemptedModels.add(`${opts.provider.id}/${opts.provider.modelId}`);
    const binding = this.modelBinding();
    this.currentBinding = binding;
    // The tool-call budget is pure arithmetic on the options, so it resolves
    // at construction: the pace line rides the initial system prompt instead
    // of a run-time mutation (no extra system row, no stub-agent hazards).
    this.maxToolCalls = resolveSubagentBudget(
      this.opts.maxToolCalls, SUBAGENT_MAX_TOOL_CALLS, SUBAGENT_MAX_TOOL_CALLS_CEILING,
    );
    const pacedSystemPrompt = this.withBudgetPace(opts.systemPrompt);
    this.catalog = opts.tools.map(tool => withDynamicTaskExecutionMode({
      ...tool,
      // Preserve the parent's provenance decision and reject unproven parallel hints.
      executionMode: tool.executionMode === "parallel" ? toolExecutionMode(tool.name, true) : "sequential",
    }, () => this.agent?.state.messages.at(-1)));
    const tools = this.visibleTools();
    this.agent = new Agent({
      identity: DESKTOP_AGENT_IDENTITY,
      // Dispatch on the run's current provider, so an escalation (or a fallback
      // between prompt calls) reaches the right transport without rebuilding
      // the loop config; the model itself travels through `prepareRequest`.
      streamFn: (model, context, options) =>
        (this.opts.streamFn ?? ((m, c, o) => this.currentBinding.streamFn(m, c, o)))(model, context, options),
      getApiKey: () => this.currentBinding.getApiKey?.(),
      convertToLlm: (messages) => convertToLlm(boundLargeToolResults(
        dedupeRepeatedToolResults(elideStaleToolResults(this.dedupeToolCalls(messages), { enabled: toolResultElisionEnabled() }), { enabled: toolResultDedupEnabled() }),
        { enabled: toolResultBoundingEnabled() })),
      // The same turn-boundary context protection the session has (ADR 0299):
      // re-estimate at each boundary, compact before the next request, degrade
      // before failing. The budget derives from this run's resolved model.
      prepareNextTurnWithContext: (context, signal) =>
        this.prepareNextTurn(context, signal),
      steeringMode: "all",
      prepareRequest: ({ context }, signal) => {
        if (signal?.aborted || this.runSignal().aborted) return;
        for (const message of context.messages) {
          const instruction = this.pendingInstructions.get(message);
          if (!instruction) continue;
          this.pendingInstructions.delete(message);
          this.opts.onInstructionDelivered?.(instruction.id, instruction.content);
        }
        return this.escalationRequestUpdate();
      },
      afterToolCall: async (context) => this.afterToolCall(context),
      beforeToolCall: async (context) => {
        this.bumpActivity();
        this.toolsInFlight += 1;
        try {
          return await opts.beforeToolCall?.(context);
        } finally {
          this.toolsInFlight -= 1;
          this.bumpActivity();
        }
      },
      initialState: {
        systemPrompt: pacedSystemPrompt,
        model: binding.model,
        tools,
        thinkingLevel: binding.agentThinkingLevel,
        messages: this.configuredExtensions
          ? this.selectedTranscript(pacedSystemPrompt, tools, initialMessages)
          : initialSystemTranscript(pacedSystemPrompt, tools, [...initialMessages]),
      },
      toolExecution: "parallel",
    });
    this.agent.subscribe((event) => this.handleEvent(event));
  }

  private get configuredExtensions(): boolean {
    return this.opts.definition.source === "user" && this.opts.definition.extensionLoading !== undefined;
  }

  /** History carries work, not grants. Keep one current baseline before the
   * resumed conversation so pi never prepends or folds a stale declaration. */
  private selectedTranscript(prompt: string, tools: AgentTool[], history: AgentMessage[]): AgentMessage[] {
    return [
      ...initialSystemTranscript(prompt, tools, []),
      ...history.filter(message => message.role !== "system"),
    ];
  }

  private visibleTools(): AgentTool[] {
    const names = this.opts.activeToolNames?.();
    return names ? this.catalog.filter(tool => names.has(tool.name)) : this.catalog;
  }

  setSystemPrompt(prompt: string): void {
    this.agent.state.messages = replaceSystemPrompt(this.agent.state.messages, prompt);
  }

  /** Queue into pi's own boundary handling, never into an in-flight request. */
  appendInstruction(instruction: QueuedInstruction): boolean {
    if (!this.acceptingInstructions || this.runSignal().aborted) return false;
    const content = composeDelegateInstruction(instruction.text);
    const message: AgentMessage = { role: "user", content, timestamp: instruction.queuedAt };
    this.pendingInstructions.set(message, { id: instruction.id, content });
    this.agent.steer(message);
    return true;
  }

  async run(): Promise<SubagentRunResult> {
    const { signal } = this.opts;
    if (signal?.aborted) {
      return this.result("aborted", "");
    }
    const onAbort = () => {
      this.runAbortController.abort();
      this.agent.abort();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let caughtError: ReturnType<typeof classifyAgentError> | undefined;
    try {
      if (this.opts.prepareSystemPrompt) {
        const prompt = await this.opts.prepareSystemPrompt(this.runSignal());
        if (this.runSignal().aborted) return this.result("aborted", "");
        const state = this.agent.state;
        state.messages = this.selectedTranscript(prompt, state.tools, state.messages);
      }
      const initialTaskMessage: AgentMessage = {
        role: "user",
        content: this.opts.task,
        timestamp: Date.now(),
      };
      const agentState = this.agent.state;
      const preflightModel = agentState?.model ?? this.modelBinding().model;
      const preflightMessages = (agentState?.messages ?? []).filter(
        (message) => message.role !== "system",
      );
      const preflightSystemPrompt =
        agentState?.systemPrompt ?? this.opts.systemPrompt;
      const preflightTools = agentState?.tools ?? this.opts.tools;
      const initialContext = await prepareDelegateTurnContext({
        messages: preflightMessages,
        additionalMessages: [initialTaskMessage],
        model: preflightModel, contextStrategy: this.opts.contextStrategy,
        taskBrief: this.opts.task,
        retentionMode: "active_turn",
        summaryModels: () =>
          delegateSummaryModels(
            this.provider,
            preflightModel,
            this.opts.sessionId,
            usage => this.recordUsage(usage),
          ),
        systemPrompt: preflightSystemPrompt,
        tools: preflightTools,
        retainTaskBriefOnDegradation: false,
        thinkingLevel: agentState?.thinkingLevel ?? this.thinkingLevel,
        signal: this.runSignal(),
      });
      if (this.runSignal().aborted) {
        return this.result("aborted", "");
      }
      if (initialContext.kind === "overflow") {
        return this.result(
          "failed",
          "",
          subagentContextOverflowError(this.provider.modelId),
        );
      }
      if (initialContext.kind !== "unchanged") {
        this.installContextOutcome(initialContext);
      }
      this.armWatchdog();
      await this.agent.prompt(this.opts.task);
      await this.agent.waitForIdle();
      while (!signal?.aborted) {
        if (this.pendingProviderRetry) {
          await this.retryPendingProviderFailure();
        } else if (this.streamError && this.useNextModel()) {
          await this.agent.continue();
          await this.agent.waitForIdle();
        } else {
          break;
        }
      }
    } catch (error) {
      caughtError = classifyAgentError(error);
    } finally {
      this.disarmWatchdog();
      this.acceptingInstructions = false;
      if (this.pendingInstructions.size) this.agent.clearSteeringQueue();
      this.pendingInstructions.clear();
      signal?.removeEventListener("abort", onAbort);
      this.finalizeCurrentAssistant();
    }

    const partial = this.partialOutput || this.lastReportText;
    if (this.watchdogTimeout && !signal?.aborted) {
      return this.result("failed", partial, this.watchdogTimeout);
    }
    if (signal?.aborted || this.turnAborted || caughtError?.code === "TURN_ABORTED") {
      return this.result("aborted", partial);
    }
    if (this.mutationTermination) {
      return this.result("failed", partial, this.mutationTermination);
    }
    const failure = caughtError ?? this.streamError;
    if (failure) return this.result("failed", partial, this.terminalError(failure));
    if (this.lastReportTruncated) {
      const produced = this.lastReportText.length;
      return this.result("failed", partial, {
        code: "SUBAGENT_OUTPUT_TRUNCATED", charactersProduced: produced,
        ...(this.opts.delegationId ? { resumeId: this.opts.delegationId } : {}),
      });
    }
    if (!this.lastReportText.trim()) {
      return this.result("failed", "", {
        code: "SUBAGENT_NO_REPORT",
        ...(this.opts.delegationId ? { resumeId: this.opts.delegationId } : {}),
      });
    }
    return this.result("completed", this.lastReportText);
  }

  private modelBinding() {
    return this.bindingFor(this.provider, this.thinkingLevel);
  }
  private dedupeToolCalls(messages: AgentMessage[]): AgentMessage[] {
    const drop = dedupeToolCallMessages(messages);
    reportDuplicateToolCallDrop(this.opts.sessionId, drop);
    return drop.messages;
  }

  private recordUsage(usage: MessageUsage): void {
    this.usage = addUsage(this.usage, usage);
    this.emit({ type: "usage", usage });
  }

  private bindingFor(
    provider: RuntimeProviderConfig,
    thinkingLevel: SubagentThinkingLevel,
  ) {
    return subagentModelBinding({
      provider,
      thinkingLevel,
      sessionId: this.opts.sessionId,
      maxTokens: this.opts.definition.maxTokens,
      onUsage: usage => this.recordUsage(usage),
      uniqueToolCalls: this.uniqueToolCalls,
    }, this.retryState);
  }

  private installContextOutcome(
    outcome: Extract<DelegateTurnUpdate, { kind: "compacted" | "degraded" }>,
  ): void {
    const state = this.agent.state;
    if (this.configuredExtensions) {
      state.messages = this.selectedTranscript(state.systemPrompt, state.tools, outcome.messages);
    } else {
      const systemMessage = state.messages.find(message => message.role === "system");
      state.messages = [
        ...(systemMessage ? [systemMessage] : []),
        ...outcome.messages.filter(message => message.role !== "system"),
      ];
    }
    if (outcome.kind === "compacted") {
      this.contextCompactions += 1;
    } else {
      this.contextDegraded = true;
    }
  }

  /**
   * Shape the delegate's next in-run turn, mirroring the session's
   * `prepareNextTurn` (ADR 0299, decisions 2-4). A compaction rewrites only
   * this agent's in-memory messages; nothing is persisted anywhere.
   */
  private async prepareNextTurn(
    turn: PrepareNextTurnContext,
    signal?: AbortSignal,
  ): Promise<AgentLoopTurnUpdate | undefined> {
    const activeTools = this.opts.activeToolNames ? this.visibleTools() : undefined;
    if (activeTools) this.agent.state.tools = activeTools;
    const outcome = await prepareDelegateTurnContext({
      messages: this.agent.state.messages,
      systemPrompt: this.agent.state.systemPrompt,
      tools: this.agent.state.tools,
      model: this.agent.state.model, contextStrategy: this.opts.contextStrategy,
      taskBrief: this.opts.task,
      retentionMode: delegateRetentionMode(turn),
      summaryModels: () =>
        delegateSummaryModels(
          this.provider,
          this.agent.state.model,
          this.opts.sessionId,
          usage => this.recordUsage(usage),
        ),
      thinkingLevel: this.agent.state.thinkingLevel,
      signal: signal ?? this.runSignal(),
    });
    if (outcome.kind === "unchanged" && !activeTools) return undefined;
    if (outcome.kind === "overflow") {
      // The Agent wrapper converts this throw into the normal error/agent_end
      // sequence; `message_end` picks the pending overflow up so the run
      // surfaces SUBAGENT_CONTEXT_OVERFLOW instead of a classified provider
      // error, and `useNextModel` still gets its fallback pass first.
      this.pendingContextOverflow = subagentContextOverflowError(
        this.provider.modelId,
      );
      throw new Error(this.pendingContextOverflow.message);
    }
    if (outcome.kind !== "unchanged") this.installContextOutcome(outcome);
    const next = outcome.kind === "unchanged" ? turn.context : {
      // The loop owns its context array. Passing state.messages would make
      // each new assistant message and tool result append to it twice (D620).
      messages: [...this.agent.state.messages],
      tools: this.agent.state.tools,
    };
    if (!activeTools) return { context: next };
    const prepared = withModelToolDeclarations(next, activeTools);
    this.agent.state.messages.push(...prepared.messages.slice(next.messages.length));
    return { context: prepared };
  }

  /** Continue the same agent at the failed request; never replay completed tools. */
  private useNextModel(): boolean {
    // An aborted turn never continues, whether the signal flipped yet or the
    // cancel was only visible on the settled message.
    if (this.runSignal().aborted || this.turnAborted || !this.streamError || this.streamError.code === "TURN_ABORTED") return false;
    if (!this.opts.fallbackModels?.length) return false;
    const failed = this.agent.state.messages.at(-1);
    // Only a provider's terminal assistant error permits fallback. Host/tool
    // failures, cancellation, and unexpected internal exceptions do not.
    if (failed?.role !== "assistant" || failed.stopReason !== "error") return false;
    if (readLocalRequestErrorDetails(failed)) return false;
    this.recordModelFailure(`${this.provider.id}/${this.provider.modelId}`, this.streamError);
    // What an alternative would actually carry: the current context minus the
    // failed assistant row (ADR 0299 decision 6 re-evaluates it against each
    // alternative's own window before switching).
    const carried = this.agent.state.messages.slice(0, -1);
    while (this.fallbackIndex < this.opts.fallbackModels.length) {
      const next = this.opts.fallbackModels[this.fallbackIndex++];
      if (!next.provider) {
        this.recordModelFailure(next.key, {
          code: "MODEL_NOT_CONFIGURED",
          message: "The configured fallback model could not be resolved.",
        });
        continue;
      }
      const identity = `${next.provider.id}/${next.provider.modelId}`;
      if (this.attemptedModels.has(identity)) continue;
      this.attemptedModels.add(identity);
      const requested = this.opts.thinkingOverride ?? next.thinkingLevel ?? this.opts.definition.thinkingLevel ?? this.opts.inheritedThinkingLevel ?? this.opts.thinkingLevel;
      const thinking = requested === "omit" ? "omit" : clampThinkingLevel(next.provider, requested);
      const binding = this.bindingFor(next.provider, thinking);
      // An alternative whose window cannot hold the carried context would fail
      // identically to the model it replaces; skip it with the reason recorded
      // instead of burning the slot on the same overflow.
      const budget = contextBudgetFor(binding.model, carried, this.opts.contextStrategy);
      if (budget.tokens >= budget.hardLimit) {
        this.recordModelFailure(identity, {
          code: "SUBAGENT_CONTEXT_OVERFLOW",
          message: `The carried context (~${budget.tokens} tokens) does not fit this model's safe budget (${budget.hardLimit} tokens).`,
        });
        continue;
      }
      this.provider = next.provider;
      this.thinkingLevel = thinking;
      this.currentBinding = binding;
      this.agent.state.model = binding.model;
      this.agent.state.thinkingLevel = binding.agentThinkingLevel;
      this.agent.state.messages = carried;
      this.streamError = undefined;
      this.providerTransientRetryAttempt = 0;
      this.providerRateLimitRetryAttempt = 0;
      this.lastReportText = "";
      this.lastReportTruncated = false;
      this.opts.onModelChange?.(this.provider, this.thinkingLevel, next.key);
      return !this.runSignal().aborted;
    }
    return false;
  }

  private recordModelFailure(model: string, error: { code: string; message: string }): void {
    error = safeDelegationFailure(error);
    this.modelFailures.push({ model, ...error });
    this.emit({
      type: "message_end",
      message: {
        ...this.newAssistantRow(),
        content: `Model ${model} failed (${error.code}): ${error.message}`,
        status: "error",
        isError: true,
      },
    });
  }

  private claimProviderRetry(
    error: ReturnType<typeof classifyAgentError>,
    _phase: "request" | "stream",
  ): number | undefined {
    if (error.details?.origin === "local") return undefined;
    const infinite = this.opts.infiniteProviderRetry === true;
    if (error.retriable && error.code === "PROVIDER_RATE_LIMITED") {
      if (!infinite && this.providerRateLimitRetryAttempt >= PROVIDER_RATE_LIMIT_MAX_RETRIES) return undefined;
      return ++this.providerRateLimitRetryAttempt;
    }
    // As in the parent, rule matches spend the shared setup/stream budget.
    if (!(error.retriable && isTransientProviderRetryCode(error.code)) &&
        !matchesAdditionalProviderRetry(error, this.opts.providerRetryRules, this.provider.id, this.retryState.status)) {
      return undefined;
    }
    if (!infinite && this.providerTransientRetryAttempt >= PROVIDER_TRANSIENT_MAX_RETRIES) return undefined;
    return ++this.providerTransientRetryAttempt;
  }

  private async retryPendingProviderFailure(): Promise<void> {
    const retryError = this.pendingProviderRetry;
    if (!retryError) return;
    this.pendingProviderRetry = undefined;
    // A failed provider stream can leave more than one assistant row after a
    // tool round. Compaction may already have replaced the failed assistant
    // with a summary or retained user message, so an assistant tail is
    // optional. Remove any failed suffix before continuing.
    const messages = removeTrailingAssistantMessages(this.agent.state.messages);
    this.agent.state.messages = messages;
    this.providerRetryInProgress = true;
    try {
      const delayMs =
        retryError.code === "PROVIDER_RATE_LIMITED"
          ? providerRateLimitDelayMs(
              this.providerRateLimitRetryAttempt,
              this.retryState.headers,
            )
          : providerSetupRetryDelayMs(
              this.providerTransientRetryAttempt,
              undefined,
              this.retryState.headers,
            );
      // A rate-limit backoff can legitimately wait minutes for the next
      // attempt; the idle watchdog must not read that wait as a hang.
      this.suspendWatchdog();
      try {
        await delayWithAbort(delayMs, this.runSignal());
      } finally {
        this.resumeWatchdog();
      }
      if (this.opts.signal?.aborted) return;
      await this.agent.continue();
      await this.agent.waitForIdle();
    } finally {
      this.providerRetryInProgress = false;
    }
  }

  /**
   * The failure the parent receives once no fallback can proceed. A provider
   * overflow is remapped to the actionable delegate code (ADR 0299, decision
   * 5) — but only here, after `useNextModel` had its chance, so a larger
   * fallback window still rescues the run.
   */
  private terminalError(error: { code: string; message: string }): { code: string; message: string } {
    if (error.code === "CONTEXT_TOO_LARGE" || error.code === "SUBAGENT_CONTEXT_OVERFLOW") {
      return subagentContextOverflowError(this.provider.modelId);
    }
    return error;
  }

  private saveScratchReport(text: string): string | undefined {
    if (this.opts.writeScope || !this.opts.scratchDir || text.length <= MAX_SUBAGENT_REPORT_CHARS) {
      return undefined;
    }
    try {
      const dir = join(
        this.opts.scratchDir,
        "delegations",
        scratchPathSegment(this.opts.parentToolCallId),
      );
      mkdirSync(dir, { recursive: true });
      const target = join(dir, "report.md");
      writeFileSync(target, text, "utf8");
      return target;
    } catch {
      return undefined;
    }
  }

  private result(
    status: SubagentRunStatus,
    report: string,
    error?: Partial<SubagentRunResult["error"]>,
  ): SubagentRunResult {
    const name = this.opts.definition.name;
    const text = report.trim();
    // A degraded run must say so, or the parent would read a partial answer
    // as a complete one (ADR 0299, decision 4).
    const degradationNote = this.contextDegraded
      ? "Note: this subagent's context exceeded its model's window and older working history was discarded without a summary, so this report may be incomplete."
      : undefined;
    const scratchReportPath = status === "completed" || text.trim()
      ? this.saveScratchReport(text)
      : undefined;
    const body = scratchReportPath
      ? `Complete subagent report (${text.length} characters) was saved to: ${scratchReportPath}`
      : text;
    return {
      agentName: name,
      modelId: this.provider.modelId,
      thinkingLevel: this.thinkingLevel,
      status,
      ...delegationReport(status, body, error, degradationNote),
      turns: this.turns,
      toolCalls: this.toolCalls,
      ...(this.usage ? { usage: this.usage } : {}),
      ...(this.modelFailures.length ? { modelFailures: [...this.modelFailures] } : {}),
      ...(this.contextCompactions > 0 ? { contextCompactions: this.contextCompactions } : {}),
      ...(this.contextDegraded ? { contextDegraded: true } : {}),
      ...(this.lastReportTruncated ? { outputTruncated: true } : {}),
      ...(scratchReportPath ? { scratchReportPath } : {}),
    };
  }

  /** Parent bookkeeping: host failures and a mutation-failure terminate. */
  private async afterToolCall(
    context: AfterToolCallContext,
  ): Promise<AfterToolCallResult | undefined> {
    this.bumpActivity();
    this.noteToolErrorForEscalation(context);
    const parent = this.opts.resolveToolOutcome?.(context);
    const terminate = parent?.terminate === true;
    if (!parent?.isError && !terminate) return undefined;
    if (terminate && parent?.error) this.mutationTermination = parent.error;
    return {
      ...(parent?.isError ? { isError: true } : {}),
      ...(terminate ? { terminate: true } : {}),
    };
  }

  /** The escalation signals the session's own cheap-turn escalation watches. */
  private noteToolErrorForEscalation(context: AfterToolCallContext): void {
    if (!this.opts.escalation) return;
    if (context.isError && !toolFailureIsEnvironment(context.result)) {
      this.consecutiveToolErrors += 1;
      this.totalToolErrors += 1;
      return;
    }
    this.consecutiveToolErrors = 0;
  }

  /**
   * Hand a stuck delegate to the escalation half, once per run, right before
   * the next provider request is built. A cheap child that keeps producing
   * tool errors would otherwise burn its whole budget on a loop the strong
   * model would break in one turn. The model swap rides the `prepareRequest`
   * update (the loop config only picks up a new model there); the transport
   * follows through the dynamic `streamFn` dispatch on `currentBinding`.
   */
  private escalationRequestUpdate() {
    const escalation = this.opts.escalation;
    if (!escalation || this.escalationUsed) return undefined;
    if (this.runSignal().aborted || this.turnAborted) return undefined;
    const target = `${escalation.provider.id}/${escalation.provider.modelId}`;
    if (`${this.provider.id}/${this.provider.modelId}` === target || this.attemptedModels.has(target)) return undefined;
    const reason = smartEscalationReason(escalation.policy, {
      consecutiveToolErrors: this.consecutiveToolErrors,
      totalToolErrors: this.totalToolErrors,
      steps: this.turns,
    });
    if (!reason) return undefined;
    this.escalationUsed = true;
    const requested = this.opts.thinkingOverride ?? this.opts.definition.thinkingLevel ?? this.opts.inheritedThinkingLevel ?? this.opts.thinkingLevel;
    const thinking = requested === "omit" ? "omit" : clampThinkingLevel(escalation.provider, requested);
    const binding = this.bindingFor(escalation.provider, thinking);
    this.provider = escalation.provider;
    this.thinkingLevel = thinking;
    this.currentBinding = binding;
    this.providerTransientRetryAttempt = 0;
    this.providerRateLimitRetryAttempt = 0;
    this.attemptedModels.add(target);
    this.consecutiveToolErrors = 0;
    this.totalToolErrors = 0;
    this.opts.onModelChange?.(escalation.provider, thinking, "escalation");
    return { model: binding.model, thinkingLevel: binding.agentThinkingLevel };
  }

  private emit(event: AgentEventEnvelope["event"]): void {
    this.opts.onEvent({
      sessionId: this.opts.sessionId,
      turnId: this.opts.turnId,
      ts: Date.now(),
      event,
      parentToolCallId: this.opts.parentToolCallId,
      agentName: this.opts.definition.name,
    });
  }

  /**
   * The idle watchdog is the only timer that may end a delegate (D328 keeps
   * duration watchdogs withdrawn: user Stop and `TaskStop` remain the owners
   * of a legitimately long run). A provider request that hangs — no bytes, no
   * error, no timeout — is neither of those: it would leave the delegation
   * record running forever and never deliver a report to the parent. The
   * watchdog fires only when the run has had no provider or tool activity at
   * all, is not inside a tool call, and is not inside a retry backoff.
   */
  private armWatchdog(): void {
    // Budgets resolve even when the idle watchdog is disabled: a delegation
    // must always carry its total bounds (ADR 0480).
    this.startedAt = Date.now();
    this.maxToolCalls = resolveSubagentBudget(
      this.opts.maxToolCalls,
      SUBAGENT_MAX_TOOL_CALLS,
      SUBAGENT_MAX_TOOL_CALLS_CEILING,
    );
    this.maxWallClockMs = resolveSubagentBudget(
      this.opts.maxWallClockMs,
      SUBAGENT_MAX_WALL_CLOCK_MS,
      SUBAGENT_MAX_WALL_CLOCK_MS_CEILING,
    );
    const idleMs = this.opts.idleWatchdogMs ?? SUBAGENT_IDLE_WATCHDOG_MS;
    if (!(idleMs > 0)) return;
    this.bumpActivity();
    const tickMs = Math.min(SUBAGENT_WATCHDOG_TICK_MS, Math.max(50, Math.floor(idleMs / 4)));
    this.watchdogTimer = setInterval(() => this.checkWatchdog(idleMs), tickMs);
    this.watchdogTimer.unref?.();
  }

  private checkWatchdog(idleMs: number): void {
    if (this.watchdogSuspended > 0 || this.watchdogTimeout) return;
    if (this.toolsInFlight > 0) {
      this.bumpActivity();
      return;
    }
    if (this.checkBudget()) return;
    if (Date.now() < this.watchdogDeadline) return;
    this.watchdogTimeout = {
      code: "SUBAGENT_IDLE_TIMEOUT",
      message: `The subagent had no provider or tool activity for ${Math.round(idleMs / 1000)}s and was settled as failed instead of hanging.`,
    };
    this.runAbortController.abort();
    this.agent.abort();
  }

  /**
   * Total-budget enforcement (ADR 0480): a delegation may not outlive its
   * tool-call or wall-clock budget, no matter how productive it looks. Trips
   * at most once; the settle path maps `watchdogTimeout` to
   * `SUBAGENT_BUDGET_EXCEEDED` and keeps the partial report.
   */
  private checkBudget(): boolean {
    if (this.watchdogTimeout) return true;
    const overCalls = this.maxToolCalls > 0 && this.toolCalls >= this.maxToolCalls;
    const elapsedMs = Date.now() - this.startedAt;
    const overWallClock = this.maxWallClockMs > 0 && elapsedMs >= this.maxWallClockMs;
    if (!overCalls && !overWallClock) return false;
    const reason = overCalls
      ? `made ${this.toolCalls} tool calls (budget ${this.maxToolCalls})`
      : `ran ${Math.round(elapsedMs / 1000)}s (budget ${Math.round(this.maxWallClockMs / 1000)}s)`;
    this.watchdogTimeout = {
      code: "SUBAGENT_BUDGET_EXCEEDED",
      message: `The subagent ${reason} and was settled as failed; its partial report was kept.`,
    };
    this.runAbortController.abort();
    this.agent.abort();
    return true;
  }

  /**
   * Near-budget wrap-up (ADR 0480): once a delegation is within
   * `BUDGET_WRAPUP_STEPS` tool calls of its ceiling, tell it to stop
   * exploring and write its report from what it already found, so a run that
   * still trips the hard ceiling settles with a partial report instead of an
   * empty one. Queued at most once per run; the hard abort is unchanged.
   */
  private queueBudgetWrapup(): void {
    if (
      this.budgetWrapupQueued
      || !this.acceptingInstructions
      || this.runSignal().aborted
      || this.watchdogTimeout
    ) return;
    if (this.maxToolCalls <= 0) return;
    const remaining = this.maxToolCalls - this.toolCalls;
    if (remaining > BUDGET_WRAPUP_STEPS) return;
    this.budgetWrapupQueued = true;
    this.appendInstruction({
      id: randomUUID(),
      text: `Tool budget nearly spent (${Math.max(remaining, 0)} calls left). Stop exploring now and write your final report from what you have already found; list explicitly what remains unverified.`,
      status: "queued",
      queuedAt: Date.now(),
    });
  }

  /**
   * Budget pacing (ADR 0480): a delegate cannot pace itself against a ceiling
   * it cannot see, and an explorer brief ("do not stop at the first hit")
   * removes its only natural stopping point. The line rides the system prompt
   * — operational guidance, like shell guidance — rather than a steering
   * message, so it costs no request turn and no history noise. Idempotent by
   * marker, so a parent `setSystemPrompt` reload re-applies it cleanly.
   */
  private withBudgetPace(prompt: string): string {
    if (!prompt || this.maxToolCalls <= 0 || prompt.includes("Tool-call budget:")) return prompt;
    return `${prompt}\n\nTool-call budget: about ${this.maxToolCalls} tool calls for this whole task. Plan to fit it: build a map of the relevant code first, write down what you find as you go, and stop to write the final report once the task is answerable. Never re-search something you have already read.`;
  }

  /**
   * Progress checkpoint (ADR 0480): every `SUBAGENT_CHECKPOINT_STEPS` tool
   * calls, require a short written report for the coordinating agent — what
   * has been established (with evidence), what remains, and whether a
   * correction is needed. A tool-only run cannot notice it is circling; a
   * written checkpoint is visible to the model itself, reaches the parent's
   * TaskList heartbeat while the run is still going, and becomes partial-
   * report material if the run still trips the ceiling. The near-budget
   * wrap-up owns the endgame; checkpoints stay out of its way.
   */
  private queueProgressCheckpoint(): void {
    if (
      this.budgetWrapupQueued
      || !this.acceptingInstructions
      || this.runSignal().aborted
      || this.watchdogTimeout
    ) return;
    if (this.maxToolCalls <= 0) return;
    if (this.maxToolCalls - this.toolCalls <= BUDGET_WRAPUP_STEPS) return;
    if (this.toolCalls < this.nextCheckpointAt) return;
    this.nextCheckpointAt = this.toolCalls + SUBAGENT_CHECKPOINT_STEPS;
    this.appendInstruction({
      id: randomUUID(),
      text: `Progress checkpoint (${this.toolCalls} of about ${this.maxToolCalls} tool calls used). Before spending more calls, write a short progress report for the coordinating agent: what you have established so far (with file:line evidence), what remains, and whether you are on track or blocked. If the task is already answerable, write the final report and stop. If you need a decision or a correction from the coordinator, say so explicitly.`,
      status: "queued",
      queuedAt: Date.now(),
    });
  }

  private disarmWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = undefined;
    }
  }

  private bumpActivity(): void {
    const idleMs = this.opts.idleWatchdogMs ?? SUBAGENT_IDLE_WATCHDOG_MS;
    this.watchdogDeadline = Date.now() + idleMs;
  }

  private suspendWatchdog(): void {
    this.watchdogSuspended += 1;
  }

  private resumeWatchdog(): void {
    this.watchdogSuspended = Math.max(0, this.watchdogSuspended - 1);
    this.bumpActivity();
  }

  private runSignal(): AbortSignal {
    return AbortSignal.any(
      this.opts.signal
        ? [this.opts.signal, this.runAbortController.signal]
        : [this.runAbortController.signal],
    );
  }

  private newAssistantRow(): UiMessage {
    return {
      id: randomUUID(),
      role: "assistant",
      content: "",
      createdAt: nowIso(),
      status: "streaming",
      modelId: this.provider.modelId,
      providerId: this.provider.id,
      parentToolCallId: this.opts.parentToolCallId,
      agentName: this.opts.definition.name,
    };
  }

  /**
   * Translate delegate events into transcript events.
   *
   * Only message and tool events are forwarded. `agent_end`, `turn_end` and
   * error events stay inside: Electron main ends the durable turn on those,
   * and a delegate finishing must never end the parent's turn.
   */
  private handleEvent(event: AgentEvent): void {
    this.bumpActivity();
    switch (event.type) {
      case "turn_start":
        this.turns += 1;
        break;
      case "turn_end":
        this.opts.onTurnEnd?.(event.message);
        break;
      case "message_start": {
        if (event.message.role !== "assistant") break;
        const content = assistantContent((event.message as AssistantMessage).content);
        const retryingAssistant = this.providerRetryInProgress
          ? this.currentAssistant
          : undefined;
        this.currentAssistant = {
          ...(retryingAssistant ?? this.newAssistantRow()),
          content: content.text,
          ...(content.hasThinking && content.thinking
            ? { thinking: content.thinking }
            : {}),
          status: "streaming",
        };
        if (retryingAssistant) {
          this.providerRetryInProgress = false;
          this.emit({ type: "message_update", message: this.currentAssistant });
        } else {
          this.emit({ type: "message_start", message: this.currentAssistant });
        }
        break;
      }
      case "message_update": {
        if (!this.currentAssistant || event.message.role !== "assistant") break;
        const content = assistantContent((event.message as AssistantMessage).content);
        const previousText = this.currentAssistant.content;
        const previousThinking = this.currentAssistant.thinking ?? "";
        const nextText = content.hasText ? content.text : previousText;
        const nextThinking = content.hasThinking
          ? content.thinking
          : previousThinking;
        const textDelta = content.hasText
          ? cumulativeDelta(previousText, content.text)
          : { delta: "", reset: false };
        const thinkingDelta = content.hasThinking
          ? cumulativeDelta(previousThinking, content.thinking)
          : { delta: "", reset: false };
        this.currentAssistant = {
          ...this.currentAssistant,
          content: nextText,
          ...(nextThinking ? { thinking: nextThinking } : {}),
          status: "streaming",
        };
        if (
          textDelta.delta ||
          thinkingDelta.delta ||
          textDelta.reset ||
          thinkingDelta.reset
        ) {
          this.emit({
            type: "message_update",
            message: this.currentAssistant,
            ...(textDelta.delta ? { deltaText: textDelta.delta } : {}),
            ...(thinkingDelta.delta ? { deltaThinking: thinkingDelta.delta } : {}),
            ...(textDelta.reset ? { resetText: true } : {}),
            ...(thinkingDelta.reset ? { resetThinking: true } : {}),
          });
        }
        break;
      }
      case "message_end": {
        if (event.message.role !== "assistant") break;
        const message = event.message as AssistantMessage;
        const content = assistantContent(message.content);
        const stopReason = message.stopReason as string | undefined;
        // Read the cancel off the settled message, the same way the session
        // runtime does: pi-ai wraps an AbortError that fired before the signal
        // flipped in a local marker whose preserved cause name is the only
        // trace of the Stop. An abort is not a failure, so it neither retries
        // nor produces an error row; other local errors stay terminal below.
        const localError = readLocalRequestErrorDetails(message);
        const aborted =
          stopReason === "aborted" || localError?.causeName === "AbortError";
        if (aborted) this.turnAborted = true;
        const failed = !aborted && stopReason === "error";
        let classifiedError: ReturnType<typeof classifyAgentError> | undefined;
        let retryAttempt: number | undefined;
        if (failed) {
          const overflow = this.pendingContextOverflow;
          this.pendingContextOverflow = undefined;
          if (overflow) {
            // The boundary guard threw after degradation still did not fit.
            // The synthetic failure message carries the thrown text; keep the
            // actionable code instead of classifying it as a provider error.
            this.streamError = overflow;
          } else {
            classifiedError = withProviderFetchFailure(
              classifyProviderError(message, this.retryState.status),
              this.retryState.failure,
            );
            retryAttempt = classifiedError.details?.origin === "local"
              ? undefined : this.claimProviderRetry(classifiedError, "stream");
            if (retryAttempt !== undefined) {
              this.pendingProviderRetry = classifiedError;
            } else {
              this.streamError = classifiedError.details?.origin === "local"
                ? classifiedError
                : { code: classifiedError.code, message: classifiedError.message };
            }
          }
        }
        if (!failed && !aborted) {
          this.providerTransientRetryAttempt = 0;
          this.providerRateLimitRetryAttempt = 0;
        }
        const messageUsage = usageFromPi(message.usage);
        this.usage = addUsage(this.usage, messageUsage);
        // Failed attempts can only supply partial output. Only a clean
        // assistant message may replace the report, never a tool-only turn.
        const text = content.hasText ? content.text : this.currentAssistant?.content ?? "";
        if (failed || aborted) {
          if (text.trim()) this.partialOutput = text;
        } else if (stopReason === "length" || stopReason === "max_tokens") {
          this.lastReportText = text;
          this.lastReportTruncated = true;
          this.partialOutput = "";
        } else if (content.text.trim()) {
          this.lastReportText = content.text;
          this.lastReportTruncated = false;
          this.partialOutput = "";
        }
        if (retryAttempt !== undefined) {
          this.currentAssistant = {
            ...(this.currentAssistant ?? this.newAssistantRow()),
            content: content.hasText
              ? content.text
              : (this.currentAssistant?.content ?? ""),
            ...(content.hasThinking && content.thinking
              ? { thinking: content.thinking }
              : {}),
            status: "streaming",
            ...(messageUsage ? { usage: messageUsage } : {}),
          };
          this.emit({ type: "message_update", message: this.currentAssistant });
          break;
        }
        const row: UiMessage = {
          ...(this.currentAssistant ?? this.newAssistantRow()),
          content: content.hasText
            ? content.text
            : (this.currentAssistant?.content ?? ""),
          ...(content.hasThinking && content.thinking
            ? { thinking: content.thinking }
            : {}),
          status: failed ? "error" : aborted ? "aborted" : "complete",
          ...(messageUsage ? { usage: messageUsage } : {}),
          ...(failed ? { isError: true } : {}),
          ...(classifiedError?.details?.origin === "local" ||
              isCertificateVerificationError(classifiedError?.details?.networkCode)
            ? { error: classifiedError } : {}),
        };
        this.currentAssistant = undefined;
        this.emit({ type: "message_end", message: row });
        break;
      }
      case "tool_execution_start":
        this.toolCalls += 1;
        this.emit({
          type: "tool_start",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
        });
        // Enforce the tool-call budget at the increment, not only on the
        // watchdog tick: a hot tool loop must stop immediately (ADR 0480).
        if (!this.checkBudget()) {
          this.queueProgressCheckpoint();
          this.queueBudgetWrapup();
        }
        break;
      case "tool_execution_update":
        this.emit({
          type: "tool_update",
          toolCallId: event.toolCallId,
          partialResult: event.partialResult,
        });
        break;
      case "tool_execution_end":
        this.emit({
          type: "tool_end",
          toolCallId: event.toolCallId,
          result: event.result,
          isError: event.isError,
        });
        break;
      default:
        break;
    }
  }

  /** Close a bubble left streaming when the run died without a message_end. */
  private finalizeCurrentAssistant(): void {
    if (!this.currentAssistant) return;
    if (this.currentAssistant.content.trim()) this.partialOutput = this.currentAssistant.content;
    this.streamError ??= safeDelegationFailure({ code: "STREAM_FAILED" });
    const row: UiMessage = { ...this.currentAssistant, status: "aborted" };
    this.currentAssistant = undefined;
    this.emit({ type: "message_end", message: row });
  }
}

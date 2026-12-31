import { CODEX_CONTEXT_STRATEGY, DEFAULT_CONTEXT_STRATEGY } from "./trusted-extensions.js";

export const MIN_ADJUSTABLE_CONTEXT_WINDOW = 128_000;

export function isContextWindowAdjustable(ceiling: number): boolean {
  return Number.isSafeInteger(ceiling) && ceiling > MIN_ADJUSTABLE_CONTEXT_WINDOW;
}

export function minContextWindowPercent(ceiling: number): number {
  return isContextWindowAdjustable(ceiling) ? Math.ceil(MIN_ADJUSTABLE_CONTEXT_WINDOW * 100 / ceiling) : 100;
}

export function applyContextWindowPercent(ceiling: number, preference?: number | null) {
  const adjustable = isContextWindowAdjustable(ceiling);
  const minPercent = minContextWindowPercent(ceiling);
  const requested = typeof preference === "number" && Number.isFinite(preference) ? Math.round(preference) : 100;
  const percent = Math.min(100, Math.max(minPercent, requested));
  const effectiveWindow = percent === 100 ? ceiling : Math.round(ceiling * percent / 100);
  return { adjustable, minPercent, percent, effectiveWindow, capped: percent < 100 };
}

/**
 * PI-Desktop style automatic compaction thresholds, tiered on the model's
 * context window (issue #3114; tier table revised 2026-12-30):
 *   - windows >= 1M   compact at 300,000 tokens
 *   - windows >= 256K compact at 200,000 tokens
 *   - smaller windows compact at window x 200/256 (78.125%), continuous with
 *     the 200K tier (256K x 200/256 = 200K).
 *
 * The tier basis is the model's context window, not the effective input
 * limit: input limits scale below the window and would push 1M-class models
 * into a lower tier. Applied in agent-runtime `automaticCompactionThresholdFor`,
 * `contextBudgetLimitsFor`, and the coordinator policy - the places that see
 * the full `ContextBudget`.
 */
export const PI_DESKTOP_COMPACTION_TRIGGER_CAP_1M_TOKENS = 300_000;
export const PI_DESKTOP_COMPACTION_TRIGGER_CAP_TOKENS = 200_000;
export const PI_DESKTOP_COMPACTION_TRIGGER_CAP_MIN_WINDOW = 256_000;
export const PI_DESKTOP_COMPACTION_TRIGGER_CAP_1M_WINDOW = 1_000_000;

export function piDesktopAutoCompactionTriggerCap(
  contextWindow: number,
): number | null {
  const window = Math.max(1, Math.round(contextWindow));
  if (window >= PI_DESKTOP_COMPACTION_TRIGGER_CAP_1M_WINDOW) {
    return PI_DESKTOP_COMPACTION_TRIGGER_CAP_1M_TOKENS;
  }
  if (window >= PI_DESKTOP_COMPACTION_TRIGGER_CAP_MIN_WINDOW) {
    return PI_DESKTOP_COMPACTION_TRIGGER_CAP_TOKENS;
  }
  return null;
}
/** Codex style automatic compaction triggers at 90% of the effective window. */
export const CODEX_AUTO_COMPACTION_TRIGGER_RATIO = 0.9;

export type BuiltinContextStrategyId =
  | typeof DEFAULT_CONTEXT_STRATEGY
  | typeof CODEX_CONTEXT_STRATEGY;

/** Normalize any strategy identifier to the built-in threshold policy it inherits. */
export function resolveBuiltinContextStrategy(
  strategy?: string,
): BuiltinContextStrategyId {
  return strategy === CODEX_CONTEXT_STRATEGY
    ? CODEX_CONTEXT_STRATEGY
    : DEFAULT_CONTEXT_STRATEGY;
}

/**
 * PI-Desktop style automatic compaction threshold below the 256K tier: the
 * 200:256 tier ratio (78.125% of the window), so the threshold is continuous
 * with the 200K cap at the tier boundary.
 */
export function piDesktopAutoCompactionThreshold(effectiveWindow: number): number {
  const window = Math.max(1, Math.round(effectiveWindow));
  return Math.max(
    1,
    Math.floor(
      (window * PI_DESKTOP_COMPACTION_TRIGGER_CAP_TOKENS) /
        PI_DESKTOP_COMPACTION_TRIGGER_CAP_MIN_WINDOW,
    ),
  );
}

/** Final PI-Desktop trigger: proportional threshold capped by the window tier. */
export function piDesktopAutoCompactionThresholdForWindow(
  contextWindow: number,
  inputLimit?: number,
): number {
  const cap = piDesktopAutoCompactionTriggerCap(contextWindow);
  const base = piDesktopAutoCompactionThreshold(inputLimit ?? contextWindow);
  return cap === null ? base : Math.max(1, Math.min(base, cap));
}

/** Codex style automatic compaction threshold (90% of the effective window). */
export function codexAutoCompactionThreshold(effectiveWindow: number): number {
  const window = Math.max(1, Math.round(effectiveWindow));
  return Math.max(1, Math.floor(window * CODEX_AUTO_COMPACTION_TRIGGER_RATIO));
}

/** Strategy-specific built-in automatic compaction threshold on an effective window. */
export function builtinAutoCompactionThresholdFor(
  effectiveWindow: number,
  strategy?: string,
): number {
  return resolveBuiltinContextStrategy(strategy) === CODEX_CONTEXT_STRATEGY
    ? codexAutoCompactionThreshold(effectiveWindow)
    : piDesktopAutoCompactionThreshold(effectiveWindow);
}

function positiveTokenCount(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.max(1, Math.round(value));
}

/** Resolve the effective input capacity, bounded by any independent input limit. */
export function resolveEffectiveInputLimit(
  model: { inputLimit?: number; limit?: { context?: number; input?: number } },
  contextWindow: number,
): number {
  const explicitInput = positiveTokenCount(model.inputLimit);
  const limitInput = positiveTokenCount(model.limit?.input);
  const limitContext = positiveTokenCount(model.limit?.context);
  // `limit.input === limit.context` is a mirror of the context window (as in
  // `genericModelConfig`), not an independent input cap that should clamp a
  // different `contextWindow`. Only treat `limit.input` as an independent limit
  // when `limit.context` is absent or strictly larger than `limit.input`.
  const declaredInput =
    explicitInput ??
    (limitInput !== undefined && (limitContext === undefined || limitInput < limitContext)
      ? limitInput
      : undefined);
  return declaredInput === undefined
    ? contextWindow
    : Math.min(contextWindow, declaredInput);
}

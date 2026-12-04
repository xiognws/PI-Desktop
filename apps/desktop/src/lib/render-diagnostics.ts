export type RenderDiagnosticStage =
  | "chat-link-scan"
  | "markdown-linkify-tree"
  | "markdown-normalize"
  | "markdown-split"
  | "markdown-react-render"
  | "code-highlight"
  | "session-switch";

export type RenderDiagnosticFields = {
  sourceLength?: number;
  longestLine?: number;
  inputNodeCount?: number;
  workCodeUnits?: number;
  linkCount?: number;
  durationMs?: number;
  baseDurationMs?: number;
  startTime?: number;
  commitTime?: number;
  reason?: string;
  messageCount?: number;
  prefetched?: boolean;
  renderPhase?: string;
};

export type RenderDiagnosticSample = RenderDiagnosticFields & {
  key: string;
  stage: RenderDiagnosticStage;
  phase: "start" | "end" | "complete";
  at: number;
};

const MAX_SAMPLES = 128;
const samples: RenderDiagnosticSample[] = [];
let sequence = 0;

// One-off troubleshooting switch for production builds. The samples it
// unlocks are content-free (durations, lengths, counts, reasons) and carry
// no user data, so leaving it on is only a small per-phase overhead. It is
// read once at module load and cached; `enable()` / `disable()` flip it at
// runtime. It can also be turned on without a rebuild via the
// `pi-desktop:render-diagnostics` localStorage key (any value other than
// "0" / "false") or by calling `enable()` from the console.
const RENDER_DIAGNOSTICS_STORAGE_KEY = "pi-desktop:render-diagnostics";

function readsStorageSwitch(): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    const value = localStorage.getItem(RENDER_DIAGNOSTICS_STORAGE_KEY);
    return value !== null && value !== "0" && value !== "false";
  } catch {
    return false;
  }
}

// Cached at module load so `enabled()` stays a plain boolean read.
let runtimeEnabled =
  typeof import.meta.env !== "undefined" &&
  (import.meta.env.DEV || import.meta.env.MODE === "test")
    ? true
    : readsStorageSwitch();

function enabled(): boolean {
  return runtimeEnabled;
}

function setRuntimeEnabled(value: boolean): void {
  runtimeEnabled = value;
}

export function enableRenderDiagnostics(): void {
  setRuntimeEnabled(true);
}

export function disableRenderDiagnostics(): void {
  setRuntimeEnabled(false);
}

function append(sample: RenderDiagnosticSample): void {
  samples.push(sample);
  if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
}

export function readRenderDiagnosticSamples(): RenderDiagnosticSample[] {
  return samples.map((sample) => ({ ...sample }));
}

export function clearRenderDiagnosticSamples(): void {
  samples.length = 0;
}

/**
 * Report a stage that took long enough for a person to notice.
 *
 * The samples above are a troubleshooting aid that a build only keeps when it
 * was loaded with the switch on; a switch that hangs a third of a second is not
 * a troubleshooting aid, it is the complaint. This line goes to `console`, which
 * main mirrors into the diagnostics log, so a slow switch is visible in
 * production without turning anything on.
 */
const SLOW_STAGE_REPORT_MS = 100;

function reportSlowStage(
  stage: RenderDiagnosticStage,
  durationMs: number,
  detail: RenderDiagnosticFields,
): void {
  if (durationMs < SLOW_STAGE_REPORT_MS) return;
  const summary = Object.entries(detail)
    .filter(([, value]) => typeof value === "number" || typeof value === "boolean" || typeof value === "string")
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(" ");
  try {
    console.warn(
      `[perf] ${stage} ${Math.round(durationMs)}ms${summary ? ` ${summary}` : ""}`,
    );
  } catch {
    // A torn-down frame can make `console` throw; reporting must never be the failure.
  }
}

/** Start a bounded, content-free record for the current synchronous phase. */
export function beginRenderDiagnostic(
  stage: RenderDiagnosticStage,
  fields: RenderDiagnosticFields = {},
): (result?: RenderDiagnosticFields) => void {
  if (!enabled()) {
    // Still measured, just not stored: only a slow phase prints anything.
    if (typeof performance === "undefined") return () => undefined;
    const startedAt = performance.now();
    return (result = {}) => {
      reportSlowStage(stage, performance.now() - startedAt, { ...fields, ...result });
    };
  }
  const key = `render-${++sequence}`;
  const startedAt = performance.now();
  append({ key, stage, phase: "start", at: startedAt, ...fields });
  return (result = {}) => {
    const at = performance.now();
    const durationMs = at - startedAt;
    append({
      key,
      stage,
      phase: "end",
      at,
      durationMs,
      ...fields,
      ...result,
    });
    reportSlowStage(stage, durationMs, { ...fields, ...result });
  };
}

/** Add a completed render measurement supplied by React Profiler. */
export function recordRenderDiagnostic(
  stage: RenderDiagnosticStage,
  fields: RenderDiagnosticFields = {},
): void {
  if (!enabled()) return;
  append({
    key: `render-${++sequence}`,
    stage,
    phase: "complete",
    at: performance.now(),
    ...fields,
  });
}

declare global {
  interface Window {
    __piDesktopRenderDiagnostics?: {
      clear: typeof clearRenderDiagnosticSamples;
      read: typeof readRenderDiagnosticSamples;
      enable: typeof enableRenderDiagnostics;
      disable: typeof disableRenderDiagnostics;
    };
  }
}

if (typeof window !== "undefined") {
  window.__piDesktopRenderDiagnostics = {
    clear: clearRenderDiagnosticSamples,
    read: readRenderDiagnosticSamples,
    enable: enableRenderDiagnostics,
    disable: disableRenderDiagnostics,
  };
}

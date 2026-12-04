/**
 * Resume the turns the previous run left unfinished, one at a time.
 *
 * "Resume" here means re-running the interrupted turn from its last assistant
 * message — the same path the transcript's own Retry action takes. It is
 * deliberately not a new "continue" prompt: that would append a message the user
 * never wrote and leave the transcript claiming authorship of it.
 *
 * The work is serialized because the alternative is the startup stampede this
 * feature exists to avoid: a machine that was running seven turns would deliver
 * seven concurrent model calls and their event streams before the window has
 * even painted.
 */

export type ResumeCandidate = { sessionId: string; turnId: string };

export type ResumeOutcome =
  /** The turn was re-dispatched and ran to completion. */
  | "resumed"
  /** The session has no assistant message to regenerate from. */
  | "no-assistant-message"
  /** The turn already ended — the snapshot predates its completion. */
  | "already-finished"
  /** Switching to the session did not take. */
  | "switch-failed"
  /** Retry ran but no turn started, so nothing is on the wire. */
  | "did-not-start"
  /** The turn started and outlived the wait; it keeps running in the background. */
  | "still-running"
  /** The store refused the switch or the retry threw. */
  | "failed";

export type ResumeStep = { sessionId: string; turnId: string; outcome: ResumeOutcome };

export type ResumeReport = { steps: ResumeStep[] };

/** How long the offer stands before it resumes on its own. */
export const RESUME_COUNTDOWN_SECONDS = 10;

/** How long a re-dispatched turn gets to report itself as running. */
export const RESUME_START_CONFIRM_MS = 5_000;

/**
 * How long one resumed turn may run before the next candidate starts anyway.
 * A resumed turn is not held hostage by a long one: the queue drains, and the
 * slow turn simply keeps going in the background.
 */
export const RESUME_TURN_WAIT_MS = 10 * 60_000;

type ResumeState = {
  /** Absent before the first selection — the app store's own shape. */
  activeSessionId?: string | null;
  messages: ReadonlyArray<{ id: string; role: string; turnId?: string }>;
  runningSessions: Record<string, boolean>;
};

/** The store actions a resume drives; read through `getState()` like any other. */
type ResumeActions = {
  selectSession(id: string, options?: { record?: boolean }): Promise<void>;
  retryAssistantMessage(id: string): Promise<void>;
};

export type ResumeStore = {
  getState(): ResumeState & ResumeActions;
};

export type ResumeDeps = {
  store: ResumeStore;
  /** Injected so tests do not sleep for real. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  startConfirmMs?: number;
  turnWaitMs?: number;
  /** Called once per candidate, as it settles. */
  onStep?: (step: ResumeStep) => void;
  /** Stops the queue between candidates; a running turn is left alone. */
  shouldStop?: () => boolean;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The last assistant message in the open transcript, if any. */
function lastAssistant(messages: ResumeState["messages"]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "assistant") return message;
  }
  return null;
}

async function waitForTurn(
  sessionId: string,
  deps: Required<Pick<ResumeDeps, "store" | "sleep" | "now" | "startConfirmMs" | "turnWaitMs">>,
): Promise<"finished" | "did-not-start" | "still-running"> {
  const isRunning = () => deps.store.getState().runningSessions[sessionId] === true;

  const startDeadline = deps.now() + deps.startConfirmMs;
  while (deps.now() < startDeadline) {
    if (isRunning()) break;
    await deps.sleep(200);
  }
  if (!isRunning()) return "did-not-start";

  const endDeadline = deps.now() + deps.turnWaitMs;
  while (deps.now() < endDeadline) {
    if (!isRunning()) return "finished";
    await deps.sleep(500);
  }
  return "still-running";
}

async function resumeOne(
  candidate: ResumeCandidate,
  deps: Required<Pick<ResumeDeps, "store" | "sleep" | "now" | "startConfirmMs" | "turnWaitMs">>,
): Promise<ResumeOutcome> {
  const { store } = deps;

  if (store.getState().activeSessionId !== candidate.sessionId) {
    await store.getState().selectSession(candidate.sessionId, { record: false });
  }
  const afterSwitch = store.getState();
  if (afterSwitch.activeSessionId !== candidate.sessionId) return "switch-failed";

  const assistant = lastAssistant(afterSwitch.messages);
  if (!assistant) return "no-assistant-message";

  // The snapshot was written up to one interval before the process died, so the
  // turn it names may have finished in that window. A different turn id owning
  // the newest reply is exactly that case: re-running it would replay work the
  // user already has.
  if (candidate.turnId && assistant.turnId && assistant.turnId !== candidate.turnId) {
    return "already-finished";
  }

  try {
    await store.getState().retryAssistantMessage(assistant.id);
  } catch {
    return "failed";
  }

  const outcome = await waitForTurn(candidate.sessionId, deps);
  if (outcome === "finished") return "resumed";
  if (outcome === "did-not-start") return "did-not-start";
  return "still-running";
}

/**
 * Walk the candidates in order, one turn at a time.
 *
 * Never throws: a resume that fails is a session the user opens by hand, and it
 * must not take the other candidates — or the app — down with it.
 */
export async function resumeInterruptedTurns(
  candidates: ReadonlyArray<ResumeCandidate>,
  deps: ResumeDeps,
): Promise<ResumeReport> {
  const resolved = {
    store: deps.store,
    sleep: deps.sleep ?? defaultSleep,
    now: deps.now ?? Date.now,
    startConfirmMs: deps.startConfirmMs ?? RESUME_START_CONFIRM_MS,
    turnWaitMs: deps.turnWaitMs ?? RESUME_TURN_WAIT_MS,
  };
  const steps: ResumeStep[] = [];
  for (const candidate of candidates) {
    if (deps.shouldStop?.()) break;
    let outcome: ResumeOutcome;
    try {
      outcome = await resumeOne(candidate, resolved);
    } catch {
      outcome = "failed";
    }
    const step: ResumeStep = { sessionId: candidate.sessionId, turnId: candidate.turnId, outcome };
    steps.push(step);
    deps.onStep?.(step);
  }
  return { steps };
}

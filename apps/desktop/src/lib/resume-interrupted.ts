/**
 * Resume the turns the previous run left unfinished, one at a time.
 *
 * "Resume" here means re-running the interrupted turn from its last assistant
 * message — the same path the transcript's own Retry action takes. It is
 * deliberately not a new "continue" prompt: that would append a message the user
 * never wrote and leave the transcript claiming authorship of it.
 *
 * When the setting is on this queue runs on its own at startup: the candidates
 * are model requests on turns that were already mid-flight when the app closed,
 * so the banner does not ask, it reports. The queue still walks them in order,
 * but it waits only for each turn to report itself as running, not for it to
 * finish: a slow first turn must not hold the second candidate back.
 */

export type ResumeCandidate = { sessionId: string; turnId: string };

/** What the previous process left unfinished, as the main process hands it over. */
export type StartupResumeOffer = {
  takenAt: number;
  clean: boolean;
  sessions: ResumeCandidate[];
};

/** How a start treats the offer: start automatically, only ask, or nothing to do. */
export type StartupResumeChoice = "auto" | "offer" | "none";

/**
 * The setting decides whether the unfinished turns resume automatically.
 * `offer` is the setting-off case — the card only asks and the interrupted
 * turns stay history until the user starts them. `decline` used to mean
 * "setting off, drop the offer"; it is kept out of the union on purpose so a
 * stale renderer never acknowledges away turns the new renderer should offer.
 */
export function startupResumeChoice(
  offer: StartupResumeOffer | null | undefined,
  settingEnabled: boolean,
): StartupResumeChoice {
  if (!offer || offer.sessions.length === 0) return "none";
  return settingEnabled ? "auto" : "offer";
}

export type ResumeOutcome =
  /** The turn was re-dispatched and confirmed started. */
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

/**
 * Outcomes that mean the store accepted the dispatch — the retry was submitted
 * and the session is (or is about to be) on the wire. Only these are safe to
 * acknowledge away from the journal: everything else should be offered again on
 * the next start.
 */
export const RESUME_STARTED_OUTCOMES: ReadonlySet<ResumeOutcome> = new Set<ResumeOutcome>([
  "resumed",
  "still-running",
]);

export type ResumeStep = { sessionId: string; turnId: string; outcome: ResumeOutcome };

export type ResumeReport = { steps: ResumeStep[] };

/** How long a re-dispatched turn gets to report itself as running. */
export const RESUME_START_CONFIRM_MS = 5_000;

/**
 * How long one resumed turn may run before the next candidate starts anyway.
 * The queue no longer waits on this; it is kept so a caller that gates a
 * follow-up action on a resumed turn can share the bound.
 */
export const RESUME_TURN_WAIT_MS = 2 * 60_000;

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
  /** Kept for backward compatibility; the queue no longer waits for a turn to end. */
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

/**
 * Wait until the session reports its re-dispatched turn as running.
 *
 * Two outcomes only: the turn got on the wire, or it never did within the
 * window. Waiting for the turn to *end* is deliberately not a third outcome —
 * the queue is allowed to submit the next candidate the moment this one
 * starts, and the long turn simply keeps going in the background.
 */
async function waitForTurn(
  sessionId: string,
  deps: Required<Pick<ResumeDeps, "store" | "sleep" | "now" | "startConfirmMs">>,
): Promise<"started" | "did-not-start"> {
  const isRunning = () => deps.store.getState().runningSessions[sessionId] === true;

  const deadline = deps.now() + deps.startConfirmMs;
  while (deps.now() < deadline) {
    if (isRunning()) return "started";
    await deps.sleep(200);
  }
  return isRunning() ? "started" : "did-not-start";
}

async function resumeOne(
  candidate: ResumeCandidate,
  deps: Required<Pick<ResumeDeps, "store" | "sleep" | "now" | "startConfirmMs">>,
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

  // The dispatch is submit-and-return: the store flips the session's running
  // flag the moment the retry is accepted. If the flag is already set before
  // we even dispatch, the turn is live and we skip the retry.
  if (afterSwitch.runningSessions[candidate.sessionId] === true) return "still-running";

  try {
    await store.getState().retryAssistantMessage(assistant.id);
  } catch {
    return "failed";
  }

  const outcome = await waitForTurn(candidate.sessionId, deps);
  return outcome === "started" ? "resumed" : "did-not-start";
}

/**
 * Walk the candidates in order, one turn at a time.
 *
 * "One at a time" means one *dispatch* at a time: the queue waits for each
 * re-dispatched turn to report itself as running and then moves on, instead of
 * holding the whole queue behind the turn finishing. A turn that runs for an
 * hour keeps running in the background while the remaining candidates are
 * submitted.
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

/** The session ids the queue actually got on the wire — the safe set to acknowledge. */
export function startedSessionIds(report: ResumeReport): string[] {
  return report.steps
    .filter((step) => RESUME_STARTED_OUTCOMES.has(step.outcome))
    .map((step) => step.sessionId);
}

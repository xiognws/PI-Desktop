/**
 * Supervisor for {@link IN_APP_PROVIDERS}.
 *
 * One boot does four things per provider, in this order, and each of them may
 * fail without stopping the app from starting:
 *
 *   1. read `inAppProvider.<id>.enabled` / `.port` from settings,
 *   2. start the gateway in its own process on the loopback port,
 *   3. wait for its `/healthz` (loopback key required) with a bounded timeout,
 *   4. create or refresh the provider row that points at it, and set its secret,
 *   5. read the model list the gateway publishes, and keep re-reading it on its
 *      own ladder when it is late.
 *
 * Step 4 does not wait for step 5. The row is the address every session dials,
 * so it is published as soon as the port answers; a model list that is slow to
 * arrive is a fact about the network, not a reason to leave sessions pointing at
 * a port this process is not listening on.
 *
 * Step 4 is idempotent: the row is found by its reserved vendor key
 * (`builtin:<id>`, see `./types.ts`), so a second boot updates instead of
 * creating a second WorkBuddy next to the first.
 *
 * A boot is a **refresh**, never a resume: the handle, port, registered row id,
 * failure text and cached balance a previous run left in this object are
 * discarded before anything starts, and the endpoint is re-published from a
 * gateway this boot verified. What is *not* trusted is a gateway nobody can
 * vouch for: a live one is shared only after it proves, on `GET /healthz` with
 * the shared loopback key, that it is this build's (`./gateway-adoption.ts`).
 *
 * The gateway a boot ends up serving is not necessarily this process's child.
 * The installation runs several instances over one database, so they share one
 * provider row; an already-serving gateway that proves it is this build's is
 * shared instead of a second one being started, and the switch stops every
 * gateway on the machine rather than one instance's. See `./gateway-adoption.ts`.
 */
import {
  IN_APP_PROVIDERS,
  inAppProviderVendorKey,
  type InAppCredentialStatus,
  type InAppProvider,
} from "./types.ts";
import { CreditsCache, readCredits, type CreditsResult } from "./credits.ts";
import { readAccount, type InAppProviderAccount } from "./account.ts";
import {
  findAdoptableGateway,
  listLocalGateways,
  portOfLoopbackUrl,
  probeAdoptableGateway,
  shutdownGateway,
} from "./gateway-adoption.ts";
import { reportedModelLimits } from "../model-discovery.ts";

/** Settings keys owned by the supervisor: `inAppProvider.<id>.{enabled,port}`. */
export const IN_APP_PROVIDER_SETTINGS_KEY = "inAppProvider";

export type ResolvedProviderSettings = { enabled: boolean; port: number };

export type HostCaller = <T>(method: string, params?: Record<string, unknown>) => Promise<T>;

export type GatewayHandle = {
  stop(): Promise<void>;
  /**
   * Report that the gateway process ended on its own.
   *
   * A gateway is a child process: it can exit without anybody asking it to
   * (crash, out-of-memory kill, the bridge giving up on the desktop sign-in).
   * The supervisor cannot see that from the handle it holds, so the starter
   * wires this hook to the process exit.
   */
  onExit?(handler: () => void): void;
};

/**
 * Delays between automatic restarts of a gateway that exited on its own.
 *
 * The last value repeats: a gateway that keeps dying is retried once a minute
 * rather than abandoned, because the row it backs stays selected in the user's
 * sessions — giving up would leave every request on that provider failing until
 * the app restarts.
 */
export const GATEWAY_RESTART_DELAYS_MS = [1_000, 5_000, 20_000, 60_000] as const;
/**
 * How long `ensure()` waits for an already-starting gateway to become healthy
 * before handing a turn the row as it stands. Kept below the 30s outer
 * readiness budget so the supervisor returns first and the outer wait never
 * holds the composer past its own bound.
 */
export const ENSURE_SETTLING_TIMEOUT_MS = 25_000;

/** A gateway that stays up this long has recovered; its crash count resets. */
const GATEWAY_STABLE_MS = 60_000;

/**
 * Delays between re-reads of a serving gateway's model list.
 *
 * Model discovery is a network round-trip: the bridge answers `/models` only
 * after it has resolved the desktop sign-in and fetched the vendor's catalog, so
 * on a slow link the read can outlast the request that asked for it. That is not
 * a gateway failure — the process is listening and the row already names its
 * port — so it must not be answered by restarting anything. The list is retried
 * on its own, much shorter ladder, while the gateway keeps serving.
 */
export const MODEL_DISCOVERY_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;

/**
 * How long to wait before asking again after the gateway refused the read
 * outright (401/403 and the rest of the 4xx family).
 *
 * A refusal is a standing answer, not a hiccup: on a machine without the vendor
 * client the bridge answers 401 on every attempt. The field logs showed one
 * WorkBuddy install writing ~1,300 "still unavailable" lines a day of the same
 * 401 while nothing about the read itself was wrong. The slow beat keeps the
 * list reachable once the sign-in appears without turning that into a 60-second
 * alarm.
 */
export const MODEL_REFUSAL_RETRY_MS = 10 * 60_000;

/** How long one model-discovery read may take before it is retried later. */
const DEFAULT_MODEL_FETCH_TIMEOUT_MS = 30_000;

/**
 * How long a reported sign-in state is trusted before the next list read
 * re-asks the gateway. A session that lapses while the window is open is the
 * case worth catching; a per-render read would be a loopback request per frame.
 */
const ACCOUNT_REFRESH_MS = 60_000;

export type StartGatewayInput = {
  provider: InAppProvider;
  /**
   * Port to listen on. A **preference**, not a requirement: `0` asks the system
   * for a free one, which is what this uses when the preferred port is taken
   * (see `InAppProviders.startOnPreferredPort`).
   */
  port: number;
  apiKey: string;
};

/** A gateway that is listening, and the port it actually bound. */
export type StartedGateway = {
  handle: GatewayHandle;
  port: number;
  /**
   * What startup learned about where this gateway gets its login. Absent for a
   * product that needs no vendor client; present on every start of one that does.
   */
  credential?: InAppCredentialStatus;
};

export type StartGateway = (input: StartGatewayInput) => Promise<StartedGateway>;

export type SupervisorLogger = (
  level: "info" | "warn" | "error",
  message: string,
  data?: Record<string, unknown>,
) => void;

export type InAppProvidersDeps = {
  providers?: readonly InAppProvider[];
  /** Host RPC (`providers.*`). */
  callHost: HostCaller;
  startGateway: StartGateway;
  /** `settings.get` result. */
  readSettings: () => Promise<Record<string, unknown>>;
  /** The loopback key the gateway is started with, generated on first use. */
  readApiKey: (provider: InAppProvider) => Promise<string>;
  fetchImpl?: typeof fetch;
  log: SupervisorLogger;
  healthTimeoutMs?: number;
  healthPollMs?: number;
  /** Pause before the one restart a cold boot gets, so the bridge can settle. */
  coldStartSettleMs?: number;
  /** Injected in tests, so a retry does not wait in real time. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  creditsTtlMs?: number;
  /** How long one model-discovery read may take; retried, never fatal. */
  modelFetchTimeoutMs?: number;
  /** Injected in tests, so the model-list ladder does not wait in real time. */
  modelRetryDelayMs?: number;
  /** Told after the provider rows this supervisor backs change. */
  onCatalogChanged?: () => void;
};

export type InAppProviderStatus = {
  id: string;
  label: string;
  /** The user's switch (`inAppProvider.<id>.enabled`), not whether it started. */
  enabled: boolean;
  port: number;
  running: boolean;
  /** Provider row this gateway backs, once it has been registered. */
  providerId: string | null;
  /** Models the gateway published on the last successful start. */
  models: number;
  /** Why the gateway is not running, when it should be. Settings shows it. */
  reason?: string;
  creditsPath?: string;
  /**
   * Whether this machine's client is signed in. Absent until the gateway has
   * answered once; `unknown` is not a claim of `signed-out`.
   */
  account?: InAppProviderAccount;
  /**
   * Where the gateway gets its login on this machine, when startup had to look.
   *
   * `desktopApp: "missing"` is the one state that explains an empty model list and
   * a hidden balance at the same time: the bridge has nothing to decrypt, so every
   * upstream call answers 401. Settings says "install and sign in" from this,
   * rather than leaving the user with a port and zero models.
   */
  credential?: InAppCredentialStatus;
};

type RuntimeProviderRow = {
  id: string;
  vendorKey?: string;
  baseUrl?: string;
  enabled?: boolean;
  models?: RuntimeModelBinding[];
};

/**
 * One saved binding, as `providers.list` reports it.
 *
 * The supervisor rewrites this row on every boot, so it must read the stored
 * binding back before writing: a model id alone would reset the user's limits and
 * capabilities to the generic defaults each time the app starts.
 */
type RuntimeModelBinding = {
  id: string;
  alias?: string;
  contextWindow?: number;
  maxTokens?: number;
  contextWindowSource?: string;
  maxTokensSource?: string;
  /** The vendor's own price multiplier, verbatim (for example "x0.29 credits"). */
  credits?: string;
  thinkingLevels?: string[];
  defaultThinkingLevel?: string | null;
  thinkingProtocol?: string;
  supportsReasoningEffort?: boolean | null;
  supportsImages?: boolean | null;
  supportsDocuments?: boolean | null;
  availableForSubagents?: boolean;
  nativeWebSearch?: boolean;
  fastModeAllowed?: boolean;
};

/** One model the gateway published, with whatever capacity it stated. */
type InAppModel = {
  id: string;
  contextWindow?: number;
  maxTokens?: number;
  /** The vendor's own price multiplier, verbatim (for example "x0.29 credits"). */
  credits?: string;
};

/**
 * What one model-discovery read produced.
 *
 * `timedOut` is kept apart from an empty list on purpose: a bridge that has not
 * fetched the vendor's catalog yet answers late, and treating that as "this
 * gateway serves no models" is what turned a slow link into a restart storm.
 */
export type ModelDiscovery = {
  models: InAppModel[];
  timedOut: boolean;
  /** HTTP status of a refusal; absent on a timeout or a transport failure. */
  status?: number;
  reason?: string;
  /**
   * The gateway's own words for a refusal, when it gave any (`error.type` and
   * `error.message` from the body). A bare status code cannot tell "the loopback
   * key was refused" from "there is no upstream credential"; this can.
   */
  detail?: string;
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether a model-list answer is worth the fast retry ladder.
 *
 * A timeout, a transport failure, or a 408/429/5xx means the bridge is booting
 * or busy: the list arrives if we ask again. A 401/403 — and the rest of the 4xx
 * family — is the gateway answering about the credential or the route, and
 * asking again in five seconds cannot change it. Those wait on the slow beat
 * ({@link MODEL_REFUSAL_RETRY_MS}) instead.
 */
export function modelDiscoveryRetryable(discovery: ModelDiscovery): boolean {
  if (discovery.timedOut) return true;
  const status = discovery.status;
  if (status === undefined) return true;
  return status === 408 || status === 429 || status >= 500;
}

/**
 * The gateway's own words for a refusal, or `undefined`.
 *
 * The bridge refuses with `{ error: { type, message } }`. Both halves are worth a log
 * line — the type is a code to grep for, the message is written for a person — and
 * neither is a credential. Bounded and never throwing: a body that cannot be read
 * costs the diagnostic, not the start, and a refusal body is never allowed to become
 * a large log record.
 */
async function refusalDetail(response: Response): Promise<string | undefined> {
  let text: string;
  try {
    text = (await response.text()).slice(0, 400).trim();
  } catch {
    return undefined;
  }
  if (text === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const parts: string[] = [];
      const error = (parsed as { error?: unknown }).error;
      if (error !== null && typeof error === "object" && !Array.isArray(error)) {
        const { type, message } = error as { type?: unknown; message?: unknown };
        if (typeof type === "string" && type.trim() !== "") parts.push(type.trim());
        if (typeof message === "string" && message.trim() !== "") parts.push(message.trim());
      }
      const message = (parsed as { message?: unknown }).message;
      if (parts.length === 0 && typeof message === "string" && message.trim() !== "") {
        parts.push(message.trim());
      }
      if (parts.length > 0) return parts.join(": ");
    }
  } catch {
    // Not JSON — the body itself is the best answer available.
  }
  return text;
}

/**
 * The price multiplier a model-list row carries, if it states one.
 *
 * Kept as the provider's own string rather than parsed into a number: it is
 * display text ("x0.29 credits"), its unit belongs to the vendor, and a model
 * with no multiplier must stay distinguishable from one priced at zero.
 */
function reportedCredits(row: unknown): { credits?: string } {
  const value = (row as { credits?: unknown } | null)?.credits;
  if (typeof value !== "string") return {};
  const trimmed = value.trim();
  return trimmed === "" ? {} : { credits: trimmed };
}

/**
 * Bindings to write for the models a gateway just published.
 *
 * Two rules, both learned from the same failure: a binding is not a model id.
 *
 *  - A model with no saved binding starts from what the gateway states, so a
 *    1M-token model is not registered as 128k.
 *  - A model that already has one keeps every stored field. The supervisor
 *    rewrites this row on each boot, and writing bare `{ id }` reset the user's
 *    limits (and capability overrides) to the generic defaults every launch.
 *
 * A published limit only replaces a stored number that the catalog, not the user,
 * owned: `contextWindowSource: "user"` is the user's own value and stays.
 */
export function bindingsFor(
  published: readonly InAppModel[],
  saved?: readonly RuntimeModelBinding[],
): Array<Record<string, unknown>> {
  const stored = new Map((saved ?? []).map((binding) => [binding.id, binding]));
  return published.map((model) => {
    const prior = stored.get(model.id);
    const limits = {
      ...(model.contextWindow !== undefined && prior?.contextWindowSource !== "user"
        ? { contextWindow: model.contextWindow }
        : {}),
      ...(model.maxTokens !== undefined && prior?.maxTokensSource !== "user"
        ? { maxTokens: model.maxTokens }
        : {}),
    };
    // Price is republished by the gateway on every refresh and is never a user
    // setting, so it follows the published row on both paths. A blank string is
    // not a price: it would render an empty badge and read as "stated, but free".
    const credits = reportedCredits(model);
    if (!prior) return { id: model.id, ...limits, ...credits };
    return {
      id: prior.id,
      ...(prior.alias !== undefined ? { alias: prior.alias } : {}),
      ...(prior.contextWindow !== undefined ? { contextWindow: prior.contextWindow } : {}),
      ...(prior.contextWindowSource !== undefined
        ? { contextWindowSource: prior.contextWindowSource }
        : {}),
      ...(prior.maxTokens !== undefined ? { maxTokens: prior.maxTokens } : {}),
      ...(prior.maxTokensSource !== undefined ? { maxTokensSource: prior.maxTokensSource } : {}),
      ...(prior.thinkingLevels !== undefined ? { thinkingLevels: prior.thinkingLevels } : {}),
      ...(prior.defaultThinkingLevel !== undefined
        ? { defaultThinkingLevel: prior.defaultThinkingLevel }
        : {}),
      ...(prior.thinkingProtocol !== undefined ? { thinkingProtocol: prior.thinkingProtocol } : {}),
      ...(prior.supportsReasoningEffort !== undefined
        ? { supportsReasoningEffort: prior.supportsReasoningEffort }
        : {}),
      ...(prior.supportsImages !== undefined ? { supportsImages: prior.supportsImages } : {}),
      ...(prior.supportsDocuments !== undefined
        ? { supportsDocuments: prior.supportsDocuments }
        : {}),
      ...(prior.availableForSubagents !== undefined
        ? { availableForSubagents: prior.availableForSubagents }
        : {}),
      ...(prior.nativeWebSearch !== undefined ? { nativeWebSearch: prior.nativeWebSearch } : {}),
      ...(prior.fastModeAllowed !== undefined ? { fastModeAllowed: prior.fastModeAllowed } : {}),
      ...limits,
      ...credits,
    };
  });
}

/** Read one provider's settings, defaulting to enabled on the descriptor port. */
export function resolveProviderSettings(
  provider: InAppProvider,
  settings: Record<string, unknown>,
): ResolvedProviderSettings {
  const root = settings[IN_APP_PROVIDER_SETTINGS_KEY];
  const scoped =
    root && typeof root === "object" && !Array.isArray(root)
      ? (root as Record<string, unknown>)[provider.id]
      : undefined;
  const record =
    scoped && typeof scoped === "object" && !Array.isArray(scoped)
      ? (scoped as Record<string, unknown>)
      : {};
  const enabled =
    typeof record.enabled === "boolean" ? record.enabled : (provider.defaultEnabled ?? true);
  const requested = record.port;
  const port =
    typeof requested === "number" &&
    Number.isInteger(requested) &&
    requested >= 1 &&
    requested <= 65535
      ? requested
      : provider.defaultPort;
  return { enabled, port };
}
export function inAppProviderOrigin(port: number): string {
  return `http://127.0.0.1:${port}`;
}

export class InAppProviders {
  private readonly providers: readonly InAppProvider[];
  private readonly callHost: HostCaller;
  private readonly startGateway: StartGateway;
  private readonly readSettings: () => Promise<Record<string, unknown>>;
  private readonly readApiKey: (provider: InAppProvider) => Promise<string>;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly log: SupervisorLogger;
  private readonly healthTimeoutMs: number;
  private readonly healthPollMs: number;
  private readonly coldStartSettleMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly handles = new Map<string, GatewayHandle>();
  /**
   * Providers whose gateway belongs to another instance of this installation.
   *
   * There is no handle for these on purpose: the process is another instance's
   * child, this supervisor must never stop it, and its exit is that instance's
   * to report. The port is published on the row exactly as a spawned gateway's
   * is, because from the runtime's side the two are indistinguishable.
   */
  private readonly adopted = new Set<string>();
  /** Last sign-in state per provider, as the gateway reported it. */
  private readonly accounts = new Map<string, InAppProviderAccount>();
  /** Where each gateway's login comes from, as the last start found it. */
  private readonly credentials = new Map<string, InAppCredentialStatus>();
  private readonly ports = new Map<string, number>();
  private readonly rowIds = new Map<string, string>();
  private readonly enabledById = new Map<string, boolean>();
  private readonly modelCounts = new Map<string, number>();
  private readonly failureReasons = new Map<string, string>();
  /** Crash count per provider, so the restart delay can grow and then hold. */
  private readonly restartAttempts = new Map<string, number>();
  /** Pending restart, keyed by provider, so a crash storm schedules one timer. */
  private readonly restartTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** When the current gateway became ready; a long-lived one resets its count. */
  private readonly startedAt = new Map<string, number>();
  /**
   * Providers whose gateway answered `/healthz` and whose row names its port.
   *
   * Kept separately from {@link handles} and {@link modelCounts}: a gateway can
   * be serving and still be without a fresh model list, and every decision that
   * asks "is it up?" — start, restart, status — must answer from this set rather
   * than from whether models arrived.
   */
  private readonly serving = new Set<string>();
  /**
   * One start per provider at a time.
   *
   * Two callers reach a start independently — the boot pass and the restart that
   * a failed boot arms — and when those overlap both spawn a gateway. The port
   * the first one bound is then held by a process nothing tracks any more, and
   * the provider can never take its own default port again for the rest of the
   * session. Serialising by provider is what makes "one gateway per provider"
   * true rather than merely likely.
   */
  private readonly startQueue = new Map<string, Promise<void>>();
  /** Pending model-list re-read, keyed by provider. */
  private readonly modelRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly modelRetryAttempts = new Map<string, number>();
  /**
   * The last model-list answer logged per provider, so the same refusal is
   * written once instead of once per retry.
   */
  private readonly modelListNoted = new Map<string, string>();
  private readonly modelFetchTimeoutMs: number;
  private readonly modelRetryDelayMs: number | undefined;
  private readonly now: () => number;
  private readonly credits: CreditsCache;
  private readonly onCatalogChanged: (() => void) | undefined;

  constructor(deps: InAppProvidersDeps) {
    this.providers = deps.providers ?? IN_APP_PROVIDERS;
    this.callHost = deps.callHost;
    this.startGateway = deps.startGateway;
    this.readSettings = deps.readSettings;
    this.readApiKey = deps.readApiKey;
    this.fetchImpl = deps.fetchImpl;
    this.log = deps.log;
    this.onCatalogChanged = deps.onCatalogChanged;
    this.healthTimeoutMs = deps.healthTimeoutMs ?? 10_000;
    this.healthPollMs = deps.healthPollMs ?? 200;
    this.coldStartSettleMs = deps.coldStartSettleMs ?? 1_500;
    this.modelFetchTimeoutMs = deps.modelFetchTimeoutMs ?? DEFAULT_MODEL_FETCH_TIMEOUT_MS;
    this.modelRetryDelayMs = deps.modelRetryDelayMs;
    this.now = deps.now ?? (() => Date.now());
    this.sleep =
      deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.credits = new CreditsCache(
      (providerId) => this.loadCredits(providerId),
      { now: deps.now, ttlMs: deps.creditsTtlMs },
    );
  }

  /**
   * Refresh every provider at startup. Never throws.
   *
   * This is the app's only startup path: it discards whatever a previous run
   * left in this supervisor — a gateway handle, its port, the row it registered,
   * the failure text, the credit cache — and then starts the gateway from
   * scratch. Resuming an inherited gateway is what lets a stale session survive
   * a restart; the runtime answers the resulting model failures by retrying, so
   * the state is replaced rather than trusted.
   */
  async start(): Promise<void> {
    this.reset();
    await this.restartAfterColdStart(await this.startMissing(this.providers));
  }

  /**
   * Bring up whichever gateways are not serving yet, and leave the rest alone.
   *
   * The session path calls this the moment a session is opened. A gateway the
   * boot already started must not be restarted here — dropping the port under the
   * session that just asked for it is worse than any staleness it could fix — so
   * this is the idempotent sibling of {@link start}.
   */
  async ensure(): Promise<void> {
    const missing: InAppProvider[] = [];
    // A handle proves a gateway process exists, not that it is healthy. During a
    // cold start the first attempt can fail health and hand the provider to the
    // retry ladder while its handle stays in `handles`; treating that as ready
    // let a turn resolve the *old* provider row and freeze a dead port into the
    // launch, which surfaced as `provider error (transport)` even though the
    // gateway came healthy seconds later. Wait for such a provider to become
    // `serving` before returning, so the row is rewritten first. Bounded by the
    // same health timeout as a fresh start, and skipped when disabled.
    const settling: InAppProvider[] = [];
    for (const provider of this.providers) {
      if (this.handles.has(provider.id) || this.adopted.has(provider.id)) {
        // An adopted gateway has no handle here, but it is not missing either: it
        // is another instance's process, and only a health probe can say whether
        // that instance is still alive.
        if (this.adopted.has(provider.id) && !(await this.adoptedStillServing(provider))) {
          missing.push(provider);
          continue;
        }
        // Another instance may have restarted the gateway this profile shares on
        // a different port while this one was idle. Catching that here is what
        // makes the new endpoint discover itself.
        await this.settleOnSharedEndpoint(provider, { refresh: true });
        if (!this.serving.has(provider.id)) settling.push(provider);
        continue;
      }
      missing.push(provider);
    }
    await this.restartAfterColdStart(await this.startMissing(missing));
    if (settling.length === 0) return;
    const deadline = this.now() + ENSURE_SETTLING_TIMEOUT_MS;
    while (settling.some((provider) => !this.serving.has(provider.id))) {
      if (this.now() >= deadline) break;
      await this.sleep(this.healthPollMs);
    }
  }

  /**
   * Whether the gateway this provider shares is still answering.
   *
   * Nobody watches an adopted gateway's process — it belongs to another instance
   * — so the session path is where a dead one is noticed. Dropping it here makes
   * the provider "missing" again, and the start that follows takes the port the
   * shared gateway left free.
   */
  private async adoptedStillServing(provider: InAppProvider): Promise<boolean> {
    const port = this.ports.get(provider.id);
    if (port !== undefined && (await this.probeGateway(provider, port))) return true;
    this.log("warn", `[in-app] ${provider.id}: the shared gateway stopped answering`, {
      port: port ?? null,
    });
    await this.forget(provider.id);
    return false;
  }

  /** Ask one port whether it is still this provider's gateway, with our key. */
  private async probeGateway(provider: InAppProvider, port: number): Promise<boolean> {
    return await probeAdoptableGateway({
      provider,
      port,
      apiKey: await this.readApiKey(provider),
      fetchImpl: this.fetchImpl ?? fetch,
    });
  }

  /** Every port on this machine already serving this provider's gateway. */
  private async localGateways(provider: InAppProvider, apiKey: string): Promise<number[]> {
    return await listLocalGateways({
      provider,
      preferredPort: this.ports.get(provider.id) ?? provider.defaultPort,
      apiKey,
      fetchImpl: this.fetchImpl ?? fetch,
    });
  }

  /**
   * Stop every in-app gateway this profile can reach on this machine.
   *
   * The switch is a statement about the machine, not about one instance's child
   * process: off means nothing is listening, and a switch-on has to start one
   * fresh gateway rather than a second one next to whatever an instance on an
   * older port is still serving. {@link shutdownGateway} is the only handle this
   * has on a process another instance started — it is the bridge's own stop
   * route, and the loopback key it demands is what proves the process is this
   * profile's.
   */
  private async stopLocalGateways(provider: InAppProvider): Promise<void> {
    await this.forget(provider.id);
    let apiKey: string;
    try {
      apiKey = await this.readApiKey(provider);
    } catch (error) {
      this.log("warn", `[in-app] ${provider.id}: cannot read the loopback key to stop gateways`, {
        error: describeError(error),
      });
      return;
    }
    const ports = await this.localGateways(provider, apiKey);
    // The row's port is added because a negotiable port can land outside the
    // range the scan walks, and the row is the one address known to be real.
    const named = await this.rowEndpointPort(provider);
    const targets = named === undefined || ports.includes(named) ? ports : [...ports, named];
    if (targets.length === 0) return;
    await Promise.all(
      targets.map((port) =>
        shutdownGateway({ provider, port, apiKey, fetchImpl: this.fetchImpl ?? fetch }),
      ),
    );
    // The bridge answers before it closes its listener, so a port is only free
    // once the probe stops answering it. Waiting for that is what lets the next
    // start bind the preferred port instead of asking the system for another.
    const deadline = Date.now() + Math.min(this.healthTimeoutMs, 2_000);
    for (;;) {
      const rows = named === undefined ? [] : [named];
      const still = [...(await this.localGateways(provider, apiKey)), ...rows].filter(
        (port, index, all) => targets.includes(port) && all.indexOf(port) === index,
      );
      const listening: number[] = [];
      for (const port of still) {
        const live = await probeAdoptableGateway({
          provider,
          port,
          apiKey,
          fetchImpl: this.fetchImpl ?? fetch,
        });
        if (live) listening.push(port);
      }
      if (listening.length === 0) {
        this.log("info", `[in-app] ${provider.id}: stopped ${targets.length} local gateway(s)`, {
          ports: targets,
        });
        return;
      }
      if (Date.now() >= deadline) {
        this.log("warn", `[in-app] ${provider.id}: a gateway is still listening`, {
          ports: listening,
        });
        return;
      }
      await this.sleep(this.healthPollMs);
    }
  }

  /**
   * One gateway per provider, and the row decides which one.
   *
   * Two instances can reach a start at the same time — a cold boot each, or both
   * restarting after the same shutdown — and then two gateways exist on two
   * ports. The row is the shared record, so the port it names wins: an instance
   * holding a different one stops its own gateway and shares the named endpoint.
   * That is deterministic without comparing ports, and it is what makes an
   * endpoint another instance restarted somewhere else discover itself. Nothing
   * here stops another instance's process; only the explicit switch does.
   */
  private async settleOnSharedEndpoint(
    provider: InAppProvider,
    options: { refresh?: boolean },
  ): Promise<boolean> {
    const port = this.ports.get(provider.id);
    if (port === undefined) return false;
    const named = await this.rowEndpointPort(provider);
    if (named === undefined || named === port) return false;
    const apiKey = await this.readApiKey(provider);
    const live = await probeAdoptableGateway({
      provider,
      port: named,
      apiKey,
      fetchImpl: this.fetchImpl ?? fetch,
    });
    if (!live) return false;
    this.log("info", `[in-app] ${provider.id}: the row names port ${named}, not ${port}`, {
      port: named,
      supersededPort: port,
    });
    await this.forget(provider.id);
    return await this.adoptGateway(provider, named, apiKey, options);
  }

  /** Start each provider once and answer the ones that are not serving. */
  private async startMissing(providers: readonly InAppProvider[]): Promise<InAppProvider[]> {
    const failed: InAppProvider[] = [];
    for (const provider of providers) {
      if (!(await this.startProvider(provider, { refresh: true }))) failed.push(provider);
    }
    return failed;
  }

  /**
   * A cold boot gets exactly one more attempt per failed gateway.
   *
   * The first pass runs before host-core has answered its handshake — the
   * settings read throws `host unavailable` — and before the bridge's own
   * upstream session is up, where it answers `/healthz` but publishes no models.
   * Both settle within seconds, and when they do the gateway is up; when they do
   * not, the user is looking at WorkBuddy offline until they toggle it by hand.
   * The host is waited for instead of slept through, so this costs nothing on a
   * machine where the first pass already worked.
   */
  private async restartAfterColdStart(failed: readonly InAppProvider[]): Promise<void> {
    if (failed.length === 0) return;
    const ids = failed.map((provider) => provider.id);
    if (!(await this.waitForHostReady())) {
      this.log("warn", "[in-app] gateways failed on a cold start and the host never answered", {
        providers: ids,
      });
      return;
    }
    await this.sleep(this.coldStartSettleMs);
    this.log("info", `[in-app] restarting ${ids.length} gateway(s) after a cold start`, {
      providers: ids,
    });
    for (const provider of failed) {
      await this.forget(provider.id);
      await this.startProvider(provider, { refresh: true });
    }
  }

  /**
   * Run one start and answer whether the gateway is serving.
   *
   * The startup pass turns a failure into a reason on the status row instead of
   * an exception: a provider that cannot start must not stop the app from booting
   * or the other providers from starting.
   */
  private async startProvider(
    provider: InAppProvider,
    options: { refresh?: boolean } = {},
  ): Promise<boolean> {
    try {
      return await this.startOnce(provider, options);
    } catch (error) {
      this.failureReasons.set(provider.id, describeError(error));
      this.log("error", `[in-app] ${provider.id}: gateway start failed`, {
        error: describeError(error),
      });
      // A gateway that cannot start is the same defect as one that died: the row
      // is still selected in the user's sessions, and the only other way back is
      // toggling the switch by hand. The ladder is what makes it self-healing.
      this.scheduleRestart(provider);
      return false;
    }
  }

  /**
   * Wait until the host answers a read, or give up on the boot's retry.
   *
   * `readSettings` is a host call, and it is the first thing every start does, so
   * it is the cheapest proof that the handshake landed.
   */
  private async waitForHostReady(): Promise<boolean> {
    const deadline = Date.now() + this.healthTimeoutMs;
    for (;;) {
      try {
        await this.readSettings();
        return true;
      } catch {
        if (Date.now() >= deadline) return false;
        await this.sleep(this.healthPollMs);
      }
    }
  }

  /**
   * Drop everything a previous run established, stopping any gateway still held
   * so its loopback port is free for the refreshed one.
   */
  private reset(): void {
    this.cancelRestarts();
    const handles = [...this.handles.values()];
    this.handles.clear();
    this.ports.clear();
    this.rowIds.clear();
    this.failureReasons.clear();
    this.modelCounts.clear();
    this.restartAttempts.clear();
    this.startedAt.clear();
    this.serving.clear();
    this.cancelModelRetries();
    this.modelRetryAttempts.clear();
    this.modelListNoted.clear();
    for (const handle of handles) {
      void handle.stop().catch((error: unknown) => {
        this.log("warn", "[in-app] gateway stop during refresh failed", {
          error: describeError(error),
        });
      });
    }
    this.credits.clear();
  }

  /** Stop every gateway this supervisor owns. Never throws. */
  async stop(): Promise<void> {
    this.cancelRestarts();
    this.cancelModelRetries();
    this.restartAttempts.clear();
    this.startedAt.clear();
    this.serving.clear();
    this.adopted.clear();
    this.modelRetryAttempts.clear();
    const handles = [...this.handles.values()];
    this.handles.clear();
    this.ports.clear();
    const settled = await Promise.allSettled(handles.map((handle) => handle.stop()));
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        this.log("warn", "[in-app] gateway stop failed", { error: describeError(outcome.reason) });
      }
    }
  }

  status(): InAppProviderStatus[] {
    return this.providers.map((provider) => {
      const running = this.handles.has(provider.id) || this.adopted.has(provider.id);
      const reason = this.failureReasons.get(provider.id);
      const account = this.accounts.get(provider.id);
      const credential = this.credentials.get(provider.id);
      // The card asks for this list every time it mounts, and a sign-in that
      // lapses while the window is open is exactly the case worth catching, so a
      // stale answer is re-read in the background — never awaited here, because
      // this is a synchronous snapshot the renderer is waiting on.
      if (running && provider.statusPath !== undefined) {
        const age = Date.now() - (account?.checkedAt ?? 0);
        if (account === undefined || age > ACCOUNT_REFRESH_MS) void this.refreshAccount(provider);
      }
      return {
        id: provider.id,
        label: provider.label,
        enabled: this.enabledById.get(provider.id) ?? (provider.defaultEnabled ?? true),
        port: this.ports.get(provider.id) ?? provider.defaultPort,
        running,
        providerId: this.rowIds.get(provider.id) ?? null,
        models: this.modelCounts.get(provider.id) ?? 0,
        ...(reason && !running ? { reason } : {}),
        ...(provider.creditsPath ? { creditsPath: provider.creditsPath } : {}),
        ...(account === undefined ? {} : { account }),
        ...(credential === undefined ? {} : { credential }),
      };
    });
  }

  /**
   * Turn one gateway on or off from settings.
   *
   * The switch is the persisted setting, not the running process: it survives a
   * restart, and it is the only thing that keeps a gateway off when the app
   * starts again. A failed start is reported through {@link status} rather than
   * thrown, because the card that asked for it has to keep rendering.
   */
  async setEnabled(providerId: string, enabled: boolean): Promise<InAppProviderStatus[]> {
    const provider = this.providers.find((candidate) => candidate.id === providerId);
    if (!provider) throw new Error(`unknown in-app provider: ${providerId}`);
    await this.updateProviderSettings(providerId, { enabled });
    await this.forget(providerId);
    this.failureReasons.delete(providerId);
    this.enabledById.set(providerId, enabled);
    if (!enabled) {
      this.modelCounts.delete(providerId);
      // "Off" is a machine-wide answer, so it stops the gateways other instances
      // of the installation are serving too rather than only this instance's.
      await this.stopLocalGateways(provider);
      await this.syncProviderRowEnabled(provider, false);
      this.log("info", `[in-app] ${provider.id}: switched off in settings`);
      return this.status();
    }
    // "On" is a clean start: everything listening is stopped first, so the next
    // gateway is one fresh process instead of a second one beside an older port.
    await this.stopLocalGateways(provider);
    await this.startProvider(provider, { refresh: true });
    return this.status();
  }

  /**
   * Re-establish one gateway without touching its switch.
   *
   * What the card's refresh button asks for: the credential a gateway cached may
   * belong to a client that has since signed out, moved or been reinstalled, so
   * this drops the cached credential and sign-in answer, restarts the gateway and
   * waits for a fresh probe before reporting. "Off" is not something to refresh
   * into, so a provider the user switched off only loses its stale state.
   */
  async refresh(providerId: string): Promise<InAppProviderStatus[]> {
    const provider = this.providers.find((candidate) => candidate.id === providerId);
    if (!provider) throw new Error(`unknown in-app provider: ${providerId}`);
    await this.forget(providerId);
    this.failureReasons.delete(providerId);
    this.accounts.delete(providerId);
    if (this.enabledById.get(providerId) === false) {
      this.log("info", `[in-app] ${provider.id}: refreshed while switched off`);
      return this.status();
    }
    // Same clean start as switching on: nothing keeps listening behind us, so the
    // next gateway is one fresh process on the port instead of a second one.
    await this.stopLocalGateways(provider);
    const started = await this.startProvider(provider, { refresh: true });
    if (started) await this.refreshAccount(provider);
    this.log("info", `[in-app] ${provider.id}: refreshed from settings`);
    return this.status();
  }

  /**
   * Merge one provider's settings scope, leaving every other key alone.
   *
   * `settings.set` writes the whole `inAppProvider` root, so the sibling
   * provider scopes and the keys this supervisor does not own (a hand-set port,
   * a switch) have to be read back and carried over rather than replaced.
   */
  private async updateProviderSettings(
    providerId: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    const settings = await this.readSettings();
    const existingRoot = settings[IN_APP_PROVIDER_SETTINGS_KEY];
    const root: Record<string, unknown> =
      existingRoot && typeof existingRoot === "object" && !Array.isArray(existingRoot)
        ? { ...(existingRoot as Record<string, unknown>) }
        : {};
    const existingScope = root[providerId];
    root[providerId] = {
      ...(existingScope && typeof existingScope === "object" && !Array.isArray(existingScope)
        ? (existingScope as Record<string, unknown>)
        : {}),
      ...patch,
    };
    await this.callHost("settings.set", { [IN_APP_PROVIDER_SETTINGS_KEY]: root });
  }

  /**
   * Remaining credit for the provider the renderer is showing.
   *
   * Every answer is written to the app log as one structured `data.credits`
   * object — successes and failures alike, including the two early exits below.
   * The chip hides on any of those outcomes, so without this line a gateway
   * that reports `free: true` or `total: 0` is indistinguishable from one that
   * was never asked. Only the decision fields are logged; the loopback key and
   * the request itself never enter this record.
   *
   * Consecutive reads that produce the same verdict for the same provider are
   * collapsed into one line: the renderer reads through the 30s cache, and a
   * burst of mounts must not turn one verdict into hundreds of rows. A change
   * — including a change after a forced refresh — always logs, so the line
   * that actually explains a hidden chip is never throttled away.
   */
  private readonly lastCreditLogs = new Map<string, string>();

  private logCreditResult(
    providerId: string,
    result: CreditsResult,
    refresh: boolean,
  ): void {
    const total = result.ok ? result.credits.total : null;
    const free = result.ok ? result.credits.free : null;
    const reason = result.ok ? null : result.reason;
    const signature = JSON.stringify({ providerId, ok: result.ok, reason, total, free });
    if (this.lastCreditLogs.get(providerId) === signature) return;
    this.lastCreditLogs.set(providerId, signature);
    this.log(result.ok ? "info" : "warn", `[in-app] ${providerId}: credits read`, {
      event: "inAppProviderCreditsRead",
      data: {
        providerId,
        ok: result.ok,
        reason,
        total,
        free,
        refresh,
      },
    });
  }

  async readProviderCredits(
    input: { providerId: string; refresh?: boolean },
  ): Promise<CreditsResult> {
    const provider = this.providerForRow(input.providerId);
    const refresh = input.refresh === true;
    if (!provider) {
      const result: CreditsResult = { ok: false, reason: "unavailable" };
      this.logCreditResult(input.providerId, result, refresh);
      return result;
    }
    if (!provider.creditsPath) {
      const result: CreditsResult = { ok: false, reason: "no_credits_path" };
      this.logCreditResult(provider.id, result, refresh);
      return result;
    }
    const result = await this.credits.read(provider.id, { refresh });
    this.logCreditResult(provider.id, result, refresh);
    return result;
  }

  /**
   * Resolve the provider a credits request is about.
   *
   * The renderer knows both handles: the descriptor id it renders (`workbuddy`)
   * and the provider row the gateway registered. Accept either, so a caller
   * cannot get an "unavailable" balance merely by naming the provider the way
   * the status list names it.
   */
  private providerForRow(requested: string): InAppProvider | undefined {
    const byDescriptor = this.providers.find((provider) => provider.id === requested);
    if (byDescriptor) return byDescriptor;
    for (const [id, row] of this.rowIds) {
      if (row === requested) return this.providers.find((provider) => provider.id === id);
    }
    return undefined;
  }

  /**
   * Ask the gateway whether this machine's client is signed in.
   *
   * The gateway holds the credential, so it holds the answer; this only relays
   * it into the status snapshot. Never throws: a gateway that cannot be asked
   * leaves the state `unknown`, which is not the same claim as `signed-out`.
   */
  private async refreshAccount(provider: InAppProvider): Promise<void> {
    if (provider.statusPath === undefined) return;
    const port = this.ports.get(provider.id);
    if (!this.handles.has(provider.id) || port === undefined) return;
    try {
      const apiKey = await this.readApiKey(provider);
      const account = await readAccount({
        origin: inAppProviderOrigin(port),
        path: provider.statusPath,
        apiKey,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      });
      this.accounts.set(provider.id, account);
      if (account.state === "signed-out") {
        this.log("warn", `[in-app] ${provider.id}: not signed in`, {
          reasonCode: account.reasonCode,
          reason: account.reason,
        });
      }
    } catch (error) {
      this.accounts.set(provider.id, {
        state: "unknown",
        reasonCode: "read-failed",
        checkedAt: Date.now(),
      });
      this.log("warn", `[in-app] ${provider.id}: sign-in state unreadable`, {
        error: describeError(error),
      });
    }
  }

  private async loadCredits(providerId: string): Promise<CreditsResult> {
    const provider = this.providers.find((candidate) => candidate.id === providerId);
    if (!provider?.creditsPath) return { ok: false, reason: "no_credits_path" };
    const port = this.ports.get(providerId);
    if (!this.handles.has(providerId) || port === undefined) {
      return { ok: false, reason: "not_running" };
    }
    const apiKey = await this.readApiKey(provider);
    return await readCredits({
      origin: inAppProviderOrigin(port),
      creditsPath: provider.creditsPath,
      apiKey,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  /**
   * Bring one gateway up and re-register its row.
   *
   * `refresh` marks the startup path: the row is rewritten even when it already
   * looks current, because the endpoint and secret it carries belong to the
   * process that just started, not to the one that was running when it was
   * stored.
   */
  private async startOne(
    provider: InAppProvider,
    options: { refresh?: boolean } = {},
  ): Promise<boolean> {
    const settings = resolveProviderSettings(provider, await this.readSettings());
    this.enabledById.set(provider.id, settings.enabled);
    if (!settings.enabled) {
      this.log("info", `[in-app] ${provider.id}: disabled in settings`);
      // Keep the host row in step with the persisted switch: a row left enabled
      // from the previous run would keep offering models that cannot connect.
      await this.syncProviderRowEnabled(provider, false);
      // A switched-off gateway is not a failed one: nothing to restart.
      return true;
    }
    // Already serving: this is the idempotent answer the session path needs. A
    // restart here would move the port under the sessions using it.
    if (this.serving.has(provider.id)) return true;
    // Up but not serving: stop it before the next attempt takes a port. A handle
    // dropped without being stopped keeps its port, and the provider never gets
    // its own port back for the rest of the session.
    if (this.handles.has(provider.id)) await this.forget(provider.id);
    const apiKey = await this.readApiKey(provider);
    // Another instance of this installation may already be serving this provider.
    // Sharing that gateway is what keeps a single port in the shared row: a
    // second gateway takes the next free port, rewrites the row to it, and leaves
    // the row pointing at nothing the moment this instance quits.
    const shared = await this.findSharedGateway(provider, settings.port, apiKey);
    if (shared !== undefined) {
      await this.adoptGateway(provider, shared, apiKey, options);
      return true;
    }
    const started = await this.startOnPreferredPort(provider, settings.port, apiKey);
    const { handle, port } = started;
    // Kept whatever the start does next: a gateway that cannot be reached still
    // told us whether the machine has the client its login comes from, and that
    // is the answer the settings card needs for an empty model list.
    if (started.credential !== undefined) this.credentials.set(provider.id, started.credential);
    this.handles.set(provider.id, handle);
    this.ports.set(provider.id, port);
    this.watch(provider, handle);
    if (!(await this.waitForHealth(provider, port))) {
      this.failureReasons.set(provider.id, `no healthy gateway on port ${port}`);
      this.log("error", `[in-app] ${provider.id}: gateway did not become healthy`, {
        port,
      });
      await this.forget(provider.id);
      this.scheduleRestart(provider);
      return false;
    }
    this.serving.add(provider.id);
    await this.announce(provider, port, apiKey, options);
    // A start that raced another instance leaves two gateways on two ports. The
    // row decides which one survives, so this one gives its own up rather than
    // serving a duplicate.
    await this.settleOnSharedEndpoint(provider, options);
    return true;
  }

  /**
   * The port another instance of this installation is already serving, if any.
   *
   * The row comes first: it is the record every instance shares, and reading it
   * is what lets the port be a preference instead of a range to scan. The scan is
   * the fallback for the one case the row cannot answer — no row yet, or a row
   * whose endpoint is stale — and it is why a first boot still finds a gateway a
   * previous version left on the default port.
   */
  private async findSharedGateway(
    provider: InAppProvider,
    preferredPort: number,
    apiKey: string,
  ): Promise<number | undefined> {
    const fetchImpl = this.fetchImpl ?? fetch;
    const named = await this.rowEndpointPort(provider);
    if (named !== undefined) {
      const live = await probeAdoptableGateway({ provider, port: named, apiKey, fetchImpl });
      if (live) return named;
    }
    return await findAdoptableGateway({ provider, preferredPort, apiKey, fetchImpl });
  }

  /** The loopback port the stored row for this provider names, if it names one. */
  private async rowEndpointPort(provider: InAppProvider): Promise<number | undefined> {
    try {
      const listed = await this.callHost<{ providers: RuntimeProviderRow[] }>("providers.list", {
        includeDisabled: true,
      });
      const row = (listed.providers ?? []).find(
        (candidate) => candidate.vendorKey === inAppProviderVendorKey(provider.id),
      );
      return portOfLoopbackUrl(row?.baseUrl);
    } catch {
      // A row this cannot be read is not a failure: the scan below still runs.
      return undefined;
    }
  }

  /**
   * Serve this provider from a gateway that is already running.
   *
   * The port is published on the row exactly as a spawned gateway's is — same
   * refresh, same model read — because from the runtime's side the two are
   * indistinguishable, and the row must name a live port either way. What is
   * deliberately not done is taking a handle: the process is another instance's
   * child, so `stop()` and the settings switch must leave it running.
   */
  private async adoptGateway(
    provider: InAppProvider,
    port: number,
    apiKey: string,
    options: { refresh?: boolean },
  ): Promise<boolean> {
    this.adopted.add(provider.id);
    this.ports.set(provider.id, port);
    this.serving.add(provider.id);
    this.log(
      "info",
      `[in-app] ${provider.id}: sharing the gateway already serving on port ${port}`,
      { port },
    );
    await this.announce(provider, port, apiKey, options);
    return true;
  }

  /**
   * Publish a serving gateway: write the row that names it, then read the models.
   *
   * The endpoint is published even when the model list is not ready yet.
   *
   * The row is what every session dials, and it still names the port a previous
   * boot used — a port this process is not listening on. Gating the row's rewrite
   * on model discovery is what left a whole boot answering
   * `provider error (transport)` against a dead loopback port while the gateway
   * sat there, healthy and unannounced.
   */
  private async announce(
    provider: InAppProvider,
    port: number,
    apiKey: string,
    options: { refresh?: boolean },
  ): Promise<void> {
    const discovery = await this.fetchModels(provider, port, apiKey);
    if (this.enabledById.get(provider.id) === false) return;
    const row = await this.upsertProviderRow(provider, port, discovery.models, apiKey, {
      refresh: options.refresh === true,
    });
    this.rowIds.set(provider.id, row.id);
    this.modelCounts.set(provider.id, row.models);
    this.failureReasons.delete(provider.id);
    this.noteReady(provider.id);
    // Publish the sign-in state before the first list read, so the settings card
    // can answer "why" the moment the window opens.
    void this.refreshAccount(provider);
    if (discovery.models.length === 0) {
      // Serving, but the list is behind: keep the gateway, keep the stored
      // bindings, and re-read the list on its own ladder.
      // The credential line is what turns this 401 into an answer: on a machine
      // without the vendor client it is `desktopApp: "missing"` every time.
      const credential = this.credentials.get(provider.id);
      this.logModelListAnswer(
        provider,
        discovery.timedOut ? "warn" : "error",
        `[in-app] ${provider.id}: no model list yet`,
        {
          port,
          providerId: row.id,
          models: row.models,
          reason: discovery.reason,
          ...(discovery.detail === undefined ? {} : { detail: discovery.detail }),
          ...(credential === undefined ? {} : { credential }),
        },
      );
      this.scheduleModelRetry(provider, modelDiscoveryRetryable(discovery));
      return;
    }
    this.modelRetryAttempts.delete(provider.id);
    this.modelListNoted.delete(provider.id);
    this.cancelModelRetry(provider.id);
    this.log("info", `[in-app] ${provider.id}: ready`, {
      port,
      providerId: row.id,
      models: row.models,
    });
  }

  /**
   * Start one provider, one start at a time.
   *
   * {@link startOne} is the whole procedure; this is the queue in front of it.
   * The boot pass and the restart a failed boot arms reach it independently, and
   * when they overlap both spawn a gateway — the second `handles.set` then
   * replaces a handle without stopping the process behind it.
   */
  private startOnce(
    provider: InAppProvider,
    options: { refresh?: boolean } = {},
  ): Promise<boolean> {
    const prior = this.startQueue.get(provider.id) ?? Promise.resolve();
    const run = prior.then(() => this.startOne(provider, options));
    // The queue holds a promise that never rejects, so one failed start cannot
    // poison every start after it.
    const marker = run.then(
      () => undefined,
      () => undefined,
    );
    this.startQueue.set(provider.id, marker);
    void marker.then(() => {
      if (this.startQueue.get(provider.id) === marker) this.startQueue.delete(provider.id);
    });
    return run;
  }

  /**
   * Start the gateway on the preferred port, or on whatever port is free.
   *
   * The preferred port is a preference, not a requirement: when another process
   * holds it — the bundled `community.workbuddy-connect` plugin's older copy of
   * this bridge defaults to the same one — asking the system for a free port is
   * better than walking upwards. A walk moves the endpoint on every collision,
   * and a walk that runs past the few ports another instance scans is what left
   * two gateways on two ports. The port the gateway reports is what gets
   * published, so nothing outside has to know which one it is.
   */
  private async startOnPreferredPort(
    provider: InAppProvider,
    port: number,
    apiKey: string,
  ): Promise<StartedGateway> {
    try {
      return await this.startGateway({ provider, port, apiKey });
    } catch (error) {
      if (!/EADDRINUSE/.test(describeError(error))) throw error;
      this.log("info", `[in-app] ${provider.id}: preferred port ${port} is in use`, {
        requestedPort: port,
      });
      const started = await this.startGateway({ provider, port: 0, apiKey });
      this.log("info", `[in-app] ${provider.id}: the system chose port ${started.port}`, {
        port: started.port,
      });
      return started;
    }
  }

  private async forget(providerId: string): Promise<void> {
    this.cancelRestart(providerId);
    this.cancelModelRetry(providerId);
    this.serving.delete(providerId);
    // Forgetting an adopted gateway only stops us pointing at it: the process is
    // another instance's child, and `handles` has no entry to stop.
    this.adopted.delete(providerId);
    const handle = this.handles.get(providerId);
    this.handles.delete(providerId);
    this.ports.delete(providerId);
    this.startedAt.delete(providerId);
    this.credentials.delete(providerId);
    if (!handle) return;
    try {
      await handle.stop();
    } catch {
      // The port is already the state we wanted.
    }
  }

  /**
   * Keep a gateway alive for as long as it is switched on.
   *
   * The exit hook is the only place that notices a gateway died: its row stays
   * selected in existing sessions, so without this the provider keeps answering
   * `ECONNREFUSED` — every request on it fails with a transport error until the
   * user restarts the app, which is exactly what the supervisor exists to avoid.
   *
   * A handle that is no longer the current one was stopped on purpose (switched
   * off, refreshed, shutting down), so its exit must not resurrect it.
   */
  private watch(provider: InAppProvider, handle: GatewayHandle): void {
    handle.onExit?.(() => {
      if (this.handles.get(provider.id) !== handle) return;
      this.handles.delete(provider.id);
      this.ports.delete(provider.id);
      this.startedAt.delete(provider.id);
      this.serving.delete(provider.id);
      this.cancelModelRetry(provider.id);
      this.failureReasons.set(provider.id, "the gateway exited; restarting it");
      this.scheduleRestart(provider);
    });
  }

  /** Record a ready gateway, and treat a long-lived one as recovered. */
  private noteReady(providerId: string): void {
    const startedAt = this.now();
    const previous = this.startedAt.get(providerId);
    if (previous === undefined || startedAt - previous >= GATEWAY_STABLE_MS) {
      this.restartAttempts.delete(providerId);
    }
    this.startedAt.set(providerId, startedAt);
  }

  /** Arm one restart timer, with the delay the crash count has reached. */
  private scheduleRestart(provider: InAppProvider): void {
    if (this.restartTimers.has(provider.id)) return;
    const attempts = this.restartAttempts.get(provider.id) ?? 0;
    const delay =
      GATEWAY_RESTART_DELAYS_MS[Math.min(attempts, GATEWAY_RESTART_DELAYS_MS.length - 1)];
    this.restartAttempts.set(provider.id, attempts + 1);
    this.log(attempts === 0 ? "warn" : "error", `[in-app] ${provider.id}: gateway exited`, {
      attempt: attempts + 1,
      delayMs: delay,
    });
    const timer = setTimeout(() => {
      this.restartTimers.delete(provider.id);
      void this.restart(provider);
    }, delay);
    // A pending restart must never be the reason the app stays alive.
    timer.unref?.();
    this.restartTimers.set(provider.id, timer);
  }

  /** Try to bring a crashed gateway back, and keep trying if it stays down. */
  private async restart(provider: InAppProvider): Promise<void> {
    // A cold-start retry may have brought it up while this timer was pending; a
    // serving gateway must not be replaced under the sessions using it.
    if (this.serving.has(provider.id)) return;
    let restored = false;
    try {
      // `startOnce` replaces a listening-but-not-serving gateway itself, and it
      // is the only place that may spawn: a second spawn here would leak a
      // gateway that keeps the provider's port for the rest of the session.
      restored = await this.startOnce(provider, { refresh: true });
    } catch (error) {
      this.failureReasons.set(provider.id, describeError(error));
      this.log("error", `[in-app] ${provider.id}: restart failed`, {
        error: describeError(error),
      });
    }
    // `enabled === false` means the user switched it off while the timer was
    // pending: that is the one case where giving up is the correct answer.
    if (!restored && this.enabledById.get(provider.id) !== false) {
      this.scheduleRestart(provider);
    }
  }

  private cancelRestart(providerId: string): void {
    const timer = this.restartTimers.get(providerId);
    if (!timer) return;
    clearTimeout(timer);
    this.restartTimers.delete(providerId);
  }

  /** Drop every pending restart, for shutdown and for a full refresh. */
  private cancelRestarts(): void {
    for (const timer of this.restartTimers.values()) clearTimeout(timer);
    this.restartTimers.clear();
  }

  /**
   * Arm one model-list re-read for a gateway that is serving without a list.
   *
   * This is deliberately not {@link scheduleRestart}: nothing about the gateway
   * is wrong, so nothing is stopped. Only the read is repeated.
   */
  private scheduleModelRetry(provider: InAppProvider, retryable = true): void {
    if (this.modelRetryTimers.has(provider.id)) return;
    const attempts = this.modelRetryAttempts.get(provider.id) ?? 0;
    const ladder =
      this.modelRetryDelayMs ??
      MODEL_DISCOVERY_RETRY_DELAYS_MS[Math.min(attempts, MODEL_DISCOVERY_RETRY_DELAYS_MS.length - 1)];
    // A refusal waits on the slow beat whatever the ladder says: asking again in
    // five seconds an answer that cannot change is a loop, not a recovery.
    const delay = retryable ? ladder : MODEL_REFUSAL_RETRY_MS;
    this.modelRetryAttempts.set(provider.id, attempts + 1);
    const timer = setTimeout(() => {
      this.modelRetryTimers.delete(provider.id);
      void this.refreshModels(provider);
    }, delay);
    // A pending list read must never be the reason the app stays alive.
    timer.unref?.();
    this.modelRetryTimers.set(provider.id, timer);
  }

  /**
   * Write a model-list answer only when it is news.
   *
   * The re-read ladder wrote one warn line per attempt, so an install whose
   * gateway answers 401 wrote ~1,300 identical lines a day. The first answer is
   * the diagnostic; every repeat after it says nothing a reader has not read.
   */
  private logModelListAnswer(
    provider: InAppProvider,
    level: "warn" | "error",
    message: string,
    data: Record<string, unknown>,
  ): void {
    const key = `${level}|${JSON.stringify(data)}`;
    if (this.modelListNoted.get(provider.id) === key) return;
    this.modelListNoted.set(provider.id, key);
    this.log(level, message, data);
  }

  private cancelModelRetry(providerId: string): void {
    const timer = this.modelRetryTimers.get(providerId);
    if (!timer) return;
    clearTimeout(timer);
    this.modelRetryTimers.delete(providerId);
  }

  private cancelModelRetries(): void {
    for (const timer of this.modelRetryTimers.values()) clearTimeout(timer);
    this.modelRetryTimers.clear();
  }

  /**
   * Re-read the model list of a gateway that is already serving.
   *
   * Neither the process nor the row's endpoint is touched: the row already names
   * a live port, so the only missing thing is the list. When it arrives, the
   * bindings are stored the same way a normal start stores them, which keeps the
   * limits and capability overrides the user set on those models.
   */
  private async refreshModels(provider: InAppProvider): Promise<void> {
    const port = this.ports.get(provider.id);
    if (!this.serving.has(provider.id) || port === undefined) return;
    const apiKey = await this.readApiKey(provider);
    const discovery = await this.fetchModels(provider, port, apiKey);
    if (!this.serving.has(provider.id)) return;
    if (discovery.models.length === 0) {
      this.logModelListAnswer(provider, "warn", `[in-app] ${provider.id}: model list still unavailable`, {
        port,
        reason: discovery.reason,
        ...(discovery.detail === undefined ? {} : { detail: discovery.detail }),
      });
      this.scheduleModelRetry(provider, modelDiscoveryRetryable(discovery));
      return;
    }
    try {
      const row = await this.upsertProviderRow(provider, port, discovery.models, apiKey, {});
      this.rowIds.set(provider.id, row.id);
      this.modelCounts.set(provider.id, row.models);
    } catch (error) {
      this.log("error", `[in-app] ${provider.id}: could not store the model list`, {
        port,
        error: describeError(error),
      });
      this.scheduleModelRetry(provider);
      return;
    }
    this.modelRetryAttempts.delete(provider.id);
    this.modelListNoted.delete(provider.id);
    this.log("info", `[in-app] ${provider.id}: model list refreshed`, {
      port,
      models: discovery.models.length,
    });
  }

  private async waitForHealth(provider: InAppProvider, port: number): Promise<boolean> {
    const request = this.fetchImpl ?? fetch;
    const origin = inAppProviderOrigin(port);
    const deadline = Date.now() + this.healthTimeoutMs;
    for (;;) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(500, this.healthPollMs * 4));
      try {
        const response = await request(`${origin}${provider.healthPath}`, {
          signal: controller.signal,
        });
        // 401 means the gateway is listening and enforcing its loopback key; the
        // key itself is proven by the model fetch that follows.
        if (response.status === 401) return true;
        if (response.ok) {
          const body: unknown = await response.json().catch(() => undefined);
          if (body && typeof body === "object" && (body as { ok?: unknown }).ok === true) {
            return true;
          }
        }
      } catch {
        // Not listening yet; the next poll answers.
      } finally {
        clearTimeout(timer);
      }
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, this.healthPollMs));
    }
  }

  /**
   * Read the models a gateway publishes.
   *
   * A read that ran out of time is reported as {@link ModelDiscovery.timedOut},
   * not as an empty catalog: the bridge answers this route only after resolving
   * the desktop sign-in and fetching the vendor's catalog, and on a slow link
   * that outlasts the read. The caller retries the list instead of restarting a
   * gateway that is doing nothing wrong.
   */
  private async fetchModels(
    provider: InAppProvider,
    port: number,
    apiKey: string,
  ): Promise<ModelDiscovery> {
    const request = this.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.modelFetchTimeoutMs);
    try {
      const response = await request(
        `${inAppProviderOrigin(port)}${provider.openaiBasePath}/models`,
        {
          headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        // Read what the gateway said. A bare `401` cannot separate "the loopback
        // key was refused" from "this machine has no upstream credential" — and on
        // a machine without the vendor client it is always the second one, which is
        // the difference between a bug in us and an install the user has to do.
        const detail = await refusalDetail(response);
        return {
          models: [],
          timedOut: false,
          status: response.status,
          reason: `the gateway answered ${response.status}`,
          ...(detail === undefined ? {} : { detail }),
        };
      }
      const payload: unknown = await response.json();
      const data =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as { data?: unknown }).data
          : undefined;
      if (!Array.isArray(data)) {
        return { models: [], timedOut: false, reason: "the gateway answered no model list" };
      }
      const models: InAppModel[] = [];
      const seen = new Set<string>();
      for (const entry of data) {
        if (!entry || typeof entry !== "object") continue;
        const id = (entry as { id?: unknown }).id;
        if (typeof id !== "string" || id.trim() === "" || seen.has(id)) continue;
        seen.add(id);
        // The gateway publishes each model's real capacity; dropping it here is
        // what left every binding at the generic 128k / 8k default.
        models.push({ id, ...reportedModelLimits(entry), ...reportedCredits(entry) });
      }
      return { models, timedOut: false };
    } catch (error) {
      const aborted =
        controller.signal.aborted || (error as { name?: unknown } | null)?.name === "AbortError";
      return {
        models: [],
        timedOut: aborted,
        reason: aborted ? "the gateway did not answer in time" : describeError(error),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async findProviderRow(provider: InAppProvider): Promise<RuntimeProviderRow | undefined> {
    const vendorKey = inAppProviderVendorKey(provider.id);
    const listed = await this.callHost<{ providers: RuntimeProviderRow[] }>("providers.list", {
      includeDisabled: true,
    });
    return (listed.providers ?? []).find((row) => row.vendorKey === vendorKey);
  }

  /**
   * Keep the host row's enabled flag in step with the settings switch.
   *
   * Disabling stops the gateway and leaves the row in place; without this the
   * row stayed enabled and the model picker kept offering models that could not
   * connect. Enabling writes the row back as part of the normal start.
   */
  private async syncProviderRowEnabled(
    provider: InAppProvider,
    enabled: boolean,
  ): Promise<void> {
    try {
      const existing = await this.findProviderRow(provider);
      if (!existing) return;
      if ((existing.enabled !== false) === enabled) return;
      await this.callHost("providers.update", { id: existing.id, enabled });
      this.notifyCatalogChanged();
    } catch (error) {
      this.log(
        "warn",
        `[in-app] ${provider.id}: could not ${enabled ? "enable" : "disable"} the provider row`,
        { error: describeError(error) },
      );
    }
  }

  private notifyCatalogChanged(): void {
    try {
      this.onCatalogChanged?.();
    } catch (error) {
      this.log("warn", "[in-app] provider catalog change listener failed", {
        error: describeError(error),
      });
    }
  }

  /**
   * Write the row this gateway backs, or create it.
   *
   * `refresh` marks the startup path: it rewrites the fields a later run must not
   * inherit, so a row stored by an earlier launch cannot keep pointing at an
   * endpoint, secret or model list this launch did not just verify.
   *
   * An empty `models` list means the gateway has not published one yet, not that
   * it has none: the endpoint and the secret are still written (a row that names
   * a dead port fails every request), and the stored bindings are left alone —
   * `providers.update` keeps any field the caller omits. Overwriting them with an
   * empty list would empty the model picker for a gateway that is merely slow.
   */
  private async upsertProviderRow(
    provider: InAppProvider,
    port: number,
    models: readonly InAppModel[],
    apiKey: string,
    options: { refresh?: boolean } = {},
  ): Promise<{ id: string; models: number }> {
    const vendorKey = inAppProviderVendorKey(provider.id);
    const existing = await this.findProviderRow(provider);
    const published = models.length > 0;
    const fields: Record<string, unknown> = {
      name: provider.label,
      vendorKey,
      type: "openai_compatible",
      protocol: "openai_compatible",
      baseUrl: `${inAppProviderOrigin(port)}${provider.openaiBasePath}`,
      authKind: "api_key_and_base_url",
      apiStyle: "chat_completions",
      secretValue: apiKey,
      ...(published ? { models: bindingsFor(models, existing?.models) } : {}),
      ...(published ? { defaultModelId: models[0]?.id } : {}),
    };
    const stored = published ? models.length : (existing?.models?.length ?? 0);
    if (existing) {
      await this.callHost("providers.update", { id: existing.id, enabled: true, ...fields });
      // `providers.update` keeps the stored credential when no new value is
      // given; the loopback key is ours to (re)assert on every boot.
      await this.callHost("providers.setSecret", { id: existing.id, secretValue: apiKey });
      this.notifyCatalogChanged();
      if (options.refresh === true) {
        this.log("info", `[in-app] ${provider.id}: row refreshed`, {
          providerId: existing.id,
          port,
          models: stored,
        });
      }
      return { id: existing.id, models: stored };
    }
    const created = await this.callHost<{ provider: RuntimeProviderRow }>(
      "providers.create",
      fields,
    );
    await this.callHost("providers.setSecret", {
      id: created.provider.id,
      secretValue: apiKey,
    });
    this.notifyCatalogChanged();
    return { id: created.provider.id, models: stored };
  }
}

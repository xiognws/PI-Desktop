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
 * A boot is a **refresh**, never a resume: whatever a previous run left behind
 * (a gateway process, its port, the row it registered) is discarded before the
 * new gateway starts. Nothing this process inherits is trusted — an inherited
 * gateway keeps the previous run's session, and a model request against it
 * fails in a way the runtime answers by retrying.
 */
import {
  IN_APP_PROVIDERS,
  inAppProviderVendorKey,
  type InAppProvider,
} from "./types.ts";
import { CreditsCache, readCredits, type CreditsResult } from "./credits.ts";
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

/** How long one model-discovery read may take before it is retried later. */
const DEFAULT_MODEL_FETCH_TIMEOUT_MS = 30_000;

export type StartGatewayInput = {
  provider: InAppProvider;
  port: number;
  apiKey: string;
};

export type StartGateway = (input: StartGatewayInput) => Promise<GatewayHandle>;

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
};

type RuntimeProviderRow = {
  id: string;
  vendorKey?: string;
  baseUrl?: string;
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
type InAppModel = { id: string; contextWindow?: number; maxTokens?: number };

/**
 * What one model-discovery read produced.
 *
 * `timedOut` is kept apart from an empty list on purpose: a bridge that has not
 * fetched the vendor's catalog yet answers late, and treating that as "this
 * gateway serves no models" is what turned a slow link into a restart storm.
 */
type ModelDiscovery = { models: InAppModel[]; timedOut: boolean; reason?: string };

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
    if (!prior) return { id: model.id, ...limits };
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
  const enabled = typeof record.enabled === "boolean" ? record.enabled : true;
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
  private readonly modelFetchTimeoutMs: number;
  private readonly modelRetryDelayMs: number | undefined;
  private readonly now: () => number;
  private readonly credits: CreditsCache;

  constructor(deps: InAppProvidersDeps) {
    this.providers = deps.providers ?? IN_APP_PROVIDERS;
    this.callHost = deps.callHost;
    this.startGateway = deps.startGateway;
    this.readSettings = deps.readSettings;
    this.readApiKey = deps.readApiKey;
    this.fetchImpl = deps.fetchImpl;
    this.log = deps.log;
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
    const missing = this.providers.filter((provider) => !this.handles.has(provider.id));
    if (missing.length === 0) return;
    await this.restartAfterColdStart(await this.startMissing(missing));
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
      const running = this.handles.has(provider.id);
      const reason = this.failureReasons.get(provider.id);
      return {
        id: provider.id,
        label: provider.label,
        enabled: this.enabledById.get(provider.id) ?? true,
        port: this.ports.get(provider.id) ?? provider.defaultPort,
        running,
        providerId: this.rowIds.get(provider.id) ?? null,
        models: this.modelCounts.get(provider.id) ?? 0,
        ...(reason && !running ? { reason } : {}),
        ...(provider.creditsPath ? { creditsPath: provider.creditsPath } : {}),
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
      this.log("info", `[in-app] ${provider.id}: switched off in settings`);
      return this.status();
    }
    await this.startProvider(provider);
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

  /** Remaining credit for the provider the renderer is showing. */
  async readProviderCredits(
    input: { providerId: string; refresh?: boolean },
  ): Promise<CreditsResult> {
    const provider = this.providerForRow(input.providerId);
    if (!provider) return { ok: false, reason: "unavailable" };
    if (!provider.creditsPath) return { ok: false, reason: "no_credits_path" };
    return await this.credits.read(provider.id, { refresh: input.refresh === true });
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
    const started = await this.startOnFreePort(provider, settings.port, apiKey);
    const { handle, port } = started;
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
    // The endpoint is published even when the model list is not ready yet.
    //
    // The row is what every session dials, and it still names the port a
    // previous boot used — a port this process is not listening on. Gating the
    // row's rewrite on model discovery is what left a whole boot answering
    // `provider error (transport)` against a dead loopback port while the
    // gateway sat there, healthy and unannounced.
    const discovery = await this.fetchModels(provider, port, apiKey);
    const row = await this.upsertProviderRow(provider, port, discovery.models, apiKey, {
      refresh: options.refresh === true,
    });
    this.rowIds.set(provider.id, row.id);
    this.modelCounts.set(provider.id, row.models);
    this.failureReasons.delete(provider.id);
    this.noteReady(provider.id);
    if (discovery.models.length === 0) {
      // Serving, but the list is behind: keep the gateway, keep the stored
      // bindings, and re-read the list on its own ladder.
      this.log(discovery.timedOut ? "warn" : "error", `[in-app] ${provider.id}: no model list yet`, {
        port,
        providerId: row.id,
        models: row.models,
        reason: discovery.reason,
      });
      this.scheduleModelRetry(provider);
      return true;
    }
    this.modelRetryAttempts.delete(provider.id);
    this.cancelModelRetry(provider.id);
    this.log("info", `[in-app] ${provider.id}: ready`, {
      port,
      providerId: row.id,
      models: row.models,
    });
    return true;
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
   * Start the gateway, moving to the next port when the configured one is taken.
   *
   * The bundled `community.workbuddy-connect` plugin runs an older copy of the
   * same bridge and defaults to the same port, and a machine that enabled that
   * plugin before this supervisor existed boots it first. Failing outright there
   * left the provider row pointing at a gateway this process does not own — its
   * key does not open that bridge — so a busy port is retried on the next few
   * instead. The row is always rewritten from the port that actually answered.
   */
  private async startOnFreePort(
    provider: InAppProvider,
    port: number,
    apiKey: string,
  ): Promise<{ handle: GatewayHandle; port: number }> {
    let candidate = port;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const handle = await this.startGateway({ provider, port: candidate, apiKey });
        if (candidate !== port) {
          this.log(
            "warn",
            `[in-app] ${provider.id}: port ${port} was in use, using ${candidate}`,
            { port: candidate, requestedPort: port },
          );
          await this.rememberPort(provider, candidate);
        }
        return { handle, port: candidate };
      } catch (error) {
        const busy = /EADDRINUSE/.test(describeError(error));
        if (!busy || candidate >= 65_535) throw error;
        candidate += 1;
        if (attempt < 3) {
          this.log("warn", `[in-app] ${provider.id}: port ${candidate - 1} is in use`, {
            nextPort: candidate,
          });
        }
      }
    }
    throw new Error(`[in-app] ${provider.id}: no free port near ${port}`);
  }

  /**
   * Keep the port this boot actually bound, so the next boot asks for it first.
   *
   * The port is local and any process can own it, so a busy one moves the
   * gateway to the next free port and the row is rewritten there. What must not
   * happen is forgetting that decision: the next boot would ask for the original
   * port again, walk the same drift, and leave the row pointing at a dead port
   * for as long as the walk takes. Remembering it makes the endpoint stable
   * across boots instead of re-derived every launch.
   */
  private async rememberPort(provider: InAppProvider, port: number): Promise<void> {
    try {
      const current = resolveProviderSettings(provider, await this.readSettings());
      if (current.port === port) return;
      await this.updateProviderSettings(provider.id, { port });
      this.log("info", `[in-app] ${provider.id}: port ${port} remembered for the next start`, {
        port,
      });
    } catch (error) {
      // A settings write that fails must not cost the boot its gateway.
      this.log("warn", `[in-app] ${provider.id}: could not remember the port in use`, {
        port,
        error: describeError(error),
      });
    }
  }

  private async forget(providerId: string): Promise<void> {
    this.cancelRestart(providerId);
    this.cancelModelRetry(providerId);
    this.serving.delete(providerId);
    const handle = this.handles.get(providerId);
    this.handles.delete(providerId);
    this.ports.delete(providerId);
    this.startedAt.delete(providerId);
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
  private scheduleModelRetry(provider: InAppProvider): void {
    if (this.modelRetryTimers.has(provider.id)) return;
    const attempts = this.modelRetryAttempts.get(provider.id) ?? 0;
    const delay =
      this.modelRetryDelayMs ??
      MODEL_DISCOVERY_RETRY_DELAYS_MS[
        Math.min(attempts, MODEL_DISCOVERY_RETRY_DELAYS_MS.length - 1)
      ];
    this.modelRetryAttempts.set(provider.id, attempts + 1);
    const timer = setTimeout(() => {
      this.modelRetryTimers.delete(provider.id);
      void this.refreshModels(provider);
    }, delay);
    // A pending list read must never be the reason the app stays alive.
    timer.unref?.();
    this.modelRetryTimers.set(provider.id, timer);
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
    if (discovery.models.length === 0) {
      this.log("warn", `[in-app] ${provider.id}: model list still unavailable`, {
        port,
        reason: discovery.reason,
      });
      this.scheduleModelRetry(provider);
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
        return { models: [], timedOut: false, reason: `the gateway answered ${response.status}` };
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
        models.push({ id, ...reportedModelLimits(entry) });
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
    const listed = await this.callHost<{ providers: RuntimeProviderRow[] }>("providers.list", {
      includeDisabled: true,
    });
    const existing = (listed.providers ?? []).find((row) => row.vendorKey === vendorKey);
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
      await this.callHost("providers.update", { id: existing.id, ...fields });
      // `providers.update` keeps the stored credential when no new value is
      // given; the loopback key is ours to (re)assert on every boot.
      await this.callHost("providers.setSecret", { id: existing.id, secretValue: apiKey });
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
    return { id: created.provider.id, models: stored };
  }
}

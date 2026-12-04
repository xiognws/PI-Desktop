import { app, globalShortcut, type Tray } from "electron";
import type { CloseBehavior } from "@pi-workspace/shared";
import type { AgentSidecar } from "../agent-sidecar";
import { resetPluginAgentTransport } from "../plugin-agent-transport";
import type { BrowserHost } from "../browser-host";
import type { HostProcess } from "../host-process";
import type { InflightCheckpointer } from "@pi-workspace/host-runtime";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import type { PluginPanelHost } from "../plugin-panel-host";
import type { PluginRuntime } from "../plugin-runtime";
import type { PluginViewHost } from "../plugin-view-host";
import type { ComposerSuggestionRelay } from "../services/composer-suggestion";
import type { AppUpdaterController } from "../updater";
import type { UserMcpRuntime } from "../user-mcp";
import type { McpControlServer } from "../mcp-control";
import type { McpOAuthManager } from "../mcp-oauth";
import { getActiveRemoteHostsBoot, setActiveRemoteHostsBoot } from "./remote-hosts";
import { runConfirmedQuitTeardown } from "./confirmed-quit";
import { clearRunMarker } from "../run-marker.js";

const QUIT_TURN_SETTLE_BUDGET_MS = 2_000;

/**
 * How long the quit may spend leaving a record for the turns it interrupted.
 *
 * Short on purpose: this runs after the abort and before host-core is disposed,
 * and it is the last thing standing between a quit and a turn whose end nobody
 * recorded. Two RPCs per running session, bounded so five stuck sessions cannot
 * hold up the quit.
 */
const INTERRUPTED_TURN_RECORD_BUDGET_MS = 1_200;

export type ShutdownState = {
  shutdownComplete: boolean;
  shutdownPromise: Promise<void> | null;
  quitting: boolean;
  quitConfirmed: boolean;
  closeBehavior: CloseBehavior;
  tray: Tray | null;
  pluginLauncherAccelerator: string | null;
  toggleWindowAccelerator: string | null;
};

export type ShutdownDependencies = {
  hasSingleInstanceLock: boolean;
  state: ShutdownState;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  getMcpControl: () => McpControlServer | null;
  activeTurns: Map<string, string>;
  /** Writes the final running-session snapshot as the quit interrupts them. */
  startupResume: { stop(): void };
  persistenceOutbox: PersistenceOutbox;
  inflightCheckpointer: InflightCheckpointer;
  flushEventPersistence: () => Promise<void>;
  /** Write the smart router's per-session memory; synchronous and cheap. */
  flushSmartRouting: () => void;
  pluginPanels: Pick<PluginPanelHost, "closeAll">;
  plugins: Pick<PluginRuntime, "disposeAll">;
  userMcp: Pick<UserMcpRuntime, "disposeAll">;
  mcpOAuth?: Pick<McpOAuthManager, "disposeAll">;
  browserHost: Pick<BrowserHost, "dispose">;
  pluginViews: Pick<PluginViewHost, "dispose">;
  /** Language servers are child processes of their own (ADR 0401). */
  lspServers?: { dispose(): Promise<void> };
  /** Composer suggestions still waiting for an answer at quit (ADR 0333). */
  composerSuggestion?: Pick<ComposerSuggestionRelay, "dispose">;
  updater: Pick<AppUpdaterController, "dispose" | "isInstallingUpdate">;
  logger: Pick<Logger, "app">;
  confirmQuitDialog: () => Promise<boolean>;
  disposePowerSaveBlockers: () => void;
  disposeSystemProxyRelay?: () => Promise<void>;
};

/** Register the last-window and before-quit resource lifecycle handlers. */
export function registerShutdownHandlers({
  hasSingleInstanceLock,
  state,
  getHost,
  getSidecar,
  getMcpControl,
  activeTurns,
  startupResume,
  persistenceOutbox,
  inflightCheckpointer,
  flushEventPersistence,
  flushSmartRouting,
  pluginPanels,
  plugins,
  userMcp,
  mcpOAuth,
  browserHost,
  pluginViews,
  lspServers,
  composerSuggestion,
  updater,
  logger,
  confirmQuitDialog,
  disposePowerSaveBlockers,
  disposeSystemProxyRelay,
}: ShutdownDependencies): void {
  let quitConfirmationPending = false;
  app.on("window-all-closed", () => {
    // The D216 tray is resident on every platform, so its presence says nothing
    // about whether the app should survive a closed window — the user's close
    // behavior does. Under "tray" a window destroyed for any reason must not
    // take the app down (the tray click recreates it); otherwise closing the
    // last window on Windows/Linux exits the app as before.
    //
    // Recorded even when it does not quit: "the app quit by itself" and "the app quit
    // because its last window went away" are otherwise indistinguishable afterwards,
    // and the second is an ordinary close nobody reports as a crash.
    logger.app("lifecycle", "info", "last window closed", {
      event: "app.windowAllClosed",
      data: {
        platform: process.platform,
        closeBehavior: state.closeBehavior,
        tray: Boolean(state.tray),
      },
    });
    if (process.platform === "darwin") return;
    if (state.closeBehavior === "tray" && state.tray) return;
    app.quit();
  });

  app.on("before-quit", (event) => {
    // A duplicate launch has no host, sidecar, panel, or outbox of its own, and
    // the shutdown sequence below would write into the running instance's data
    // directory. Let it exit straight away.
    if (!hasSingleInstanceLock) return;
    if (state.shutdownComplete) return;
    event.preventDefault();
    if (state.shutdownPromise || quitConfirmationPending) return;
    // First line of the sequence: a run marker cleared with no `app.shutdown` after this
    // means the process died inside shutdown, which is a different bug from a crash and
    // was previously indistinguishable from one.
    logger.app("lifecycle", "info", "shutdown sequence started", {
      event: "app.shutdown.start",
      data: { closeBehavior: state.closeBehavior, quitting: state.quitting },
    });

    // Show a confirmation dialog on the first explicit quit (Cmd+Q, tray quit,
    // application-menu Quit). The data-saving shutdown runs after confirmation.
    // Skip confirmation in automated probe/capture modes where no human is
    // present to interact with the dialog.
    const isAutomatedMode =
      process.env.PI_DESKTOP_BOOT_PROBE === "1" ||
      process.env.PI_DESKTOP_SUPERVISION_PROBE === "1" ||
      process.env.PI_DESKTOP_CAPTURE === "1";
    // Skip confirmation for the quit that an in-app update performs. The
    // installer for that update was already spawned before app.quit(), and it
    // aborts once the app stays alive for a few seconds, so deferring this quit
    // behind a dialog fails the update. There is no decision left either: the
    // user chose "restart to update" to get here.
    const isUpdateRestart = updater.isInstallingUpdate();
    if (!state.quitConfirmed && !isAutomatedMode && !isUpdateRestart) {
      state.quitConfirmed = true;
      quitConfirmationPending = true;
      void confirmQuitDialog().then(
        (confirmed) => {
          quitConfirmationPending = false;
          if (confirmed) {
            app.quit();
          } else {
            // User cancelled: allow future quit requests to prompt again.
            state.quitConfirmed = false;
          }
        },
        (error: unknown) => {
          quitConfirmationPending = false;
          logger.app("lifecycle", "warn", "quit confirmation failed; allowing shutdown", {
            data: String(error),
          });
          app.quit();
        },
      );
      return;
    }

    state.quitting = true;
    // Persist the confirmed shutdown before any awaited cleanup so a forced
    // process termination still leaves an observable lifecycle boundary.
    logger.app("lifecycle", "info", "app shutdown");
    // Reaching here means the run ended on purpose: no breadcrumb for the next start.
    clearRunMarker();
    // The quit can no longer be cancelled; services that must survive a
    // cancelled confirmation stop only from here (issue #2048).
    runConfirmedQuitTeardown(logger);
    disposePowerSaveBlockers();
    state.tray?.destroy();
    state.tray = null;
    if (state.pluginLauncherAccelerator) {
      globalShortcut.unregister(state.pluginLauncherAccelerator);
      state.pluginLauncherAccelerator = null;
    }
    if (state.toggleWindowAccelerator) {
      globalShortcut.unregister(state.toggleWindowAccelerator);
      state.toggleWindowAccelerator = null;
    }
    state.shutdownPromise = (async () => {
      // Close every paired remote host before the local host-core so any
      // in-flight remote turn's abort still goes over a live socket. Bounded
      // parallelism inside `closeAll`; safe to run before local disposals.
      const remoteHostsShutdown = getActiveRemoteHostsBoot()?.closeAll();
      setActiveRemoteHostsBoot(null);
      // Replies still streaming are stopped through the sidecar first so their
      // aborted final rows can reach the transcript while host-core is alive;
      // whatever does not make it in time is covered by the last checkpoint
      // (D299). Bounded: a quit must not hang on an unresponsive provider.
      // The exact snapshot goes first, while `activeTurns` still holds every
      // live turn: it is what the next start resumes from, and the aborts below
      // are what empty the map.
      startupResume.stop();
      await settleRunningTurnsForQuit({
        activeTurns,
        getHost,
        getSidecar,
        inflightCheckpointer,
        persistenceOutbox,
        logger,
      });
      // Panel windows and docked views are the only pages that call the plugin
      // runtime over the panel bridge. They are torn down, and their pages are
      // waited for, before the runtime and the host stop: a call such a page
      // already sent while its surface was closing is otherwise answered by a
      // runtime that is already shutting down, and surfaces as a bridge failure
      // nobody can act on. The wait is bounded inside the hosts, so a page that
      // refuses to close cannot hold up the quit.
      const pluginSurfacesShutdown = Promise.allSettled([
        pluginPanels.closeAll(),
        pluginViews.dispose(),
      ]);
      await pluginSurfacesShutdown;
      // Stop event production before draining the terminal writes. A finished
      // turn can already have left activeTurns while its branch archive is
      // still awaiting the host; closing host-core first loses that archive.
      const sidecarShutdown = getSidecar()?.dispose();
      await Promise.allSettled([sidecarShutdown]);
      // The plugin agent transport is a loopback listener this process started;
      // closing it here keeps a quit from leaving a port open behind it.
      await resetPluginAgentTransport();
      await inflightCheckpointer.flushAll();
      // The owed sticky turn is the one thing that must survive a restart, and a
      // restart is exactly when a turn has just died. Written before the drains below,
      // because none of them may get to run.
      flushSmartRouting();
      let persistenceTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const settled = await Promise.race([
          flushEventPersistence().then(() => true),
          new Promise<boolean>((resolve) => {
            persistenceTimer = setTimeout(() => resolve(false), QUIT_TURN_SETTLE_BUDGET_MS);
          }),
        ]);
        if (!settled) {
          logger.app("lifecycle", "warn", "quit before event persistence settled");
        }
      } finally {
        if (persistenceTimer) clearTimeout(persistenceTimer);
      }
      await persistenceOutbox.flush(getHost);
      const hostShutdown = getHost()?.dispose();
      const mcpShutdown = getMcpControl()?.stop();
      updater.dispose();
      // Plugin hosts are stopped as a shutdown, not left for the process teardown
      // to kill: an unannounced exit is indistinguishable from a crash, and would
      // end every quit in error logs, toasts, and restarts into a closing app.
      const pluginShutdown = plugins.disposeAll();
      userMcp.disposeAll();
      mcpOAuth?.disposeAll();
      browserHost.dispose();
      // A language server is a child process that outlives its session by design
      // (ADR 0401). Its own teardown is a shutdown, not an exit, so the quit does
      // not look to the supervisor like a crash.
      const lspShutdown = lspServers?.dispose();
      composerSuggestion?.dispose();
      inflightCheckpointer.dispose();

      try {
        await hostShutdown;
      } catch (error) {
        logger.app("lifecycle", "warn", "host shutdown failed", { data: String(error) });
      }
      await Promise.allSettled([
        pluginShutdown,
        sidecarShutdown,
        mcpShutdown,
        remoteHostsShutdown,
        lspShutdown,
      ]);
      await disposeSystemProxyRelay?.();
    })();

    const releaseQuit = () => {
      state.shutdownComplete = true;
      app.quit();
    };
    void state.shutdownPromise.then(releaseQuit, releaseQuit);
  });
}

type TurnSettlementDependencies = {
  activeTurns: Map<string, string>;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  inflightCheckpointer: InflightCheckpointer;
  persistenceOutbox: PersistenceOutbox;
  logger: Pick<Logger, "app">;
};

async function settleRunningTurnsForQuit({
  activeTurns,
  getHost,
  getSidecar,
  inflightCheckpointer,
  persistenceOutbox,
  logger,
}: TurnSettlementDependencies): Promise<void> {
  const sessions = [...activeTurns.keys()];
  // Taken before the aborts drain the map: these are the turns whose end nobody
  // else will record, and each carries the id the ledger entry needs.
  const interrupted = [...activeTurns.entries()];
  const deadline = Date.now() + QUIT_TURN_SETTLE_BUDGET_MS;
  // The newest snapshot of every streaming reply lands first: it is the
  // fallback if the abort below does not produce a final row in time.
  await inflightCheckpointer.flushAll();
  if (sessions.length === 0) {
    await persistenceOutbox.flush(getHost);
    return;
  }
  const sidecar = getSidecar();
  if (sidecar) {
    await Promise.allSettled(
      sessions.map((sessionId) =>
        Promise.race([
          sidecar.call("agent.abort", { sessionId }),
          new Promise((resolve) => setTimeout(resolve, 800)),
        ]),
      ),
    );
  }
  // The abort surfaces as message_end + error/agent_end, which finishTurn
  // turns into a settled turn and an outbox append. Wait for that, bounded.
  while (Date.now() < deadline) {
    await persistenceOutbox.flush(getHost);
    if (activeTurns.size === 0 && persistenceOutbox.size() === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await persistenceOutbox.flush(getHost);
  await recordInterruptedTurns({ interrupted, getHost, logger });
  if (activeTurns.size > 0 || persistenceOutbox.size() > 0) {
    logger.app("lifecycle", "warn", "quit before streaming replies settled", {
      data: { running: activeTurns.size, pendingAppends: persistenceOutbox.size() },
    });
  }
}

/**
 * Leave a record for every turn the quit interrupted.
 *
 * The kernel writes its own boundary when a turn ends — a stop included — but a
 * quit kills the kernel with the turn mid-step, so that boundary never happens
 * and the ledger keeps a `turn-start` with nothing after it. A resumed session
 * reads that as "something was running and nothing says how it ended", which is
 * the gap the record exists to close. Main is the process that outlives the
 * abort, so the entry is written here.
 *
 * A turn that did get a closing entry is left alone: the kernel's own record is
 * the better one, and two boundaries for one turn would read as two turns.
 */
async function recordInterruptedTurns({
  interrupted,
  getHost,
  logger,
}: {
  interrupted: ReadonlyArray<[string, string]>;
  getHost: () => HostProcess | null;
  logger: Pick<Logger, "app">;
}): Promise<void> {
  if (interrupted.length === 0) return;
  const host = getHost();
  if (!host) return;
  const deadline = Date.now() + INTERRUPTED_TURN_RECORD_BUDGET_MS;
  for (const [sessionId, turnId] of interrupted) {
    if (Date.now() >= deadline) {
      logger.app("lifecycle", "warn", "quit: no time left to record the interrupted turns", {
        data: { remaining: interrupted.length },
      });
      return;
    }
    try {
      const listed = await host.call<{ entries?: Array<{ turnId?: string | null; kind?: string }> }>(
        "session.ledger.list",
        { sessionId, limit: 60 },
        INTERRUPTED_TURN_RECORD_BUDGET_MS,
      );
      const alreadyClosed = (listed?.entries ?? []).some(
        (entry) => entry.turnId === turnId && entry.kind !== "turn-start",
      );
      if (alreadyClosed) continue;
      await host.call(
        "session.ledger.append",
        {
          sessionId,
          turnId,
          kind: "pause",
          text: "The client was closed while this turn was running; nothing recorded how it ended.",
        },
        INTERRUPTED_TURN_RECORD_BUDGET_MS,
      );
      // Settle the turn as well as describing it: `interrupted` is the status the
      // session list reads to show that this turn never answered. Without it a quit
      // mid-turn left the row looking like idle history, which is exactly the state
      // the sidebar could not show. A turn the user stopped by hand is not here —
      // the kernel already wrote its own boundary.
      await host.call(
        "session.endTurn",
        { turnId, status: "interrupted", errorCode: "INTERRUPTED_TURN" },
        INTERRUPTED_TURN_RECORD_BUDGET_MS,
      );
    } catch (error) {
      // A quit still quits: the turn is over either way, and this only costs the
      // resumed session the sentence that would have explained it.
      logger.app("lifecycle", "warn", "quit: could not record an interrupted turn", {
        data: { sessionId, turnId, error: String(error) },
      });
    }
  }
}

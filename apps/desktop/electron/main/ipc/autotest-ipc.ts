import { IPC, type AutotestWorkbenchSnapshot } from "@pi-desktop/shared";
import { AUTOTEST_UI_URL } from "../../autotest/ui-protocol";
import type { AutotestWorkbenchView, WorkbenchBounds } from "../../autotest/workbench-view";
import type { WorkbenchTheme } from "../../autotest/workbench-theme";
import { isWorkbenchTheme } from "../../autotest/workbench-theme";
import type { AutotestService } from "../../autotest/service";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { IpcRegistrar } from "./types";

/**
 * Host methods `autotestCall` may reach.
 *
 * A keep-list, not a prefix: this channel is a read path for the surface, not a
 * way for the renderer to call anything `autotest.*` happens to expose. Adding a
 * method here is a deliberate decision that the renderer may read it.
 */
export const AUTOTEST_HOST_READ_METHODS = new Set([
  "autotest.projects.list",
  "autotest.projects.caseStats",
  "autotest.cases.list",
  "autotest.scripts.list",
  "autotest.requirements.list",
  "autotest.runs.list",
  "autotest.runs.status",
  "autotest.executions.list",
  "autotest.cases.get",
  "autotest.cases.history",
  "autotest.bugs.list",
  "autotest.pending.list",
  "autotest.runs.get",
  "autotest.executions.get",
  "autotest.executions.cases",
  "autotest.executions.junit",
  "autotest.runs.reportContent",
  "autotest.repo.conflicts",
  "autotest.env.status",
]);

/**
 * Host methods `autotestCall` may write through (ADR 0413 step D).
 *
 * A second keep-list, deliberately separate from the read one: a write is a
 * different promise from a read — it changes a project's files or rows — so a
 * method lands here by its own decision, never because it shares a prefix with
 * something that was granted. The two lists are disjoint; a method that both
 * reads and writes is split into two names instead.
 *
 * Step D2 added the project registry, requirement files, case rows and script
 * files; step D3 added defect transitions, approval decisions and plan creation.
 * Step D4 adds the engine-forwarded ones — `scripts.check`/`gate`, prompt
 * overrides and stage adapters — which the host answers by spawning the engine
 * with `--stdio-call` for that one request, because they still need
 * engine-side state (syntax-check tooling, the prompt files under the engine's
 * service root, the adapter validation).
 */
export const AUTOTEST_HOST_WRITE_METHODS = new Set<string>([
  "autotest.projects.create",
  "autotest.projects.update",
  "autotest.projects.delete",
  "autotest.requirements.upload",
  "autotest.requirements.delete",
  "autotest.cases.create",
  "autotest.cases.update",
  "autotest.cases.delete",
  "autotest.scripts.create",
  "autotest.scripts.saveContent",
  "autotest.scripts.setResources",
  "autotest.bugs.update",
  "autotest.bugs.updateStatus",
  "autotest.pending.decide",
  "autotest.plans.create",
  "autotest.scripts.check",
  "autotest.scripts.gate",
  "autotest.prompts.save",
  "autotest.stages.saveAdapter",
  "autotest.stages.saveManual",
  "autotest.workflow.prdParse",
  "autotest.workflow.caseDesign",
  "autotest.workflow.caseReview",
  "autotest.workflow.scriptAuthor",
  "autotest.workflow.logAnalyze",
  "autotest.workflow.saveDutContract",
  "autotest.pending.create",
  "autotest.runs.execute",
  "autotest.runs.report",
  "autotest.repo.merge",
  "autotest.executions.run",
  "autotest.scripts.run",
  "autotest.executions.cancel",
  "autotest.cases.run",
  "autotest.plans.fire",
]);

/**
 * Host methods the workbench may reach for AutoTest's own knowledge base.
 *
 * A third keep-list, and a fixed scope. `knowledge.*` is a shared module with a
 * `scope` parameter, so an exit that let the page choose one would hand external
 * content the client's `pi.sqlite`: personal notes plus every client project's
 * knowledge. This exit answers only the methods below and always sends
 * `scope: "autotest"` with the project id the page named (ADR 0482), which
 * resolves to that project's own `data.db` and to nothing else.
 *
 * The list is exactly what the pipeline and knowledge pages call — no more. A
 * page that needs another method adds it here, deliberately.
 */
export const AUTOTEST_HOST_KNOWLEDGE_METHODS = new Set<string>([
  "knowledge.documents.list",
  "knowledge.documents.stats",
  "knowledge.documents.importFromSpecs",
  "knowledge.documents.uploadBatch",
  "knowledge.documents.patch",
  "knowledge.documents.chunks",
  "knowledge.documents.delete",
  "knowledge.documents.deleteBatch",
  "knowledge.records.search",
  "knowledge.recipe.locators",
]);

/** Whether either keep-list allows `method` through `autotestCall`. */
export function isAutotestHostMethod(method: string): boolean {
  return AUTOTEST_HOST_READ_METHODS.has(method) || AUTOTEST_HOST_WRITE_METHODS.has(method);
}

/**
 * The AutoTest surface's channels.
 *
 * The renderer owns *where* the workbench sits and *when* it is visible; main
 * owns the service and the one `WebContentsView`, because a native view always
 * draws above renderer content. Every answer here is the same snapshot shape, so
 * the surface has one state machine instead of a set of flags that can disagree.
 *
 * `attach` starts the service when it is stopped: reaching the surface is itself
 * the first use, exactly as opening the old detached window was.
 */
export type AutotestIpcDependencies = {
  registrar: IpcRegistrar;
  service: AutotestService;
  view: AutotestWorkbenchView;
  /** The detached window the application menu opens, reused by the surface. */
  openWindow: () => void;
  /** The host process AutoTest reads are answered by (ADR 0413 step B). */
  getHost: () => HostProcess | null;
  logger?: Pick<Logger, "app">;
};

/**
 * What the main process must supply for the AutoTest channels to exist: the
 * service behind them and the view that hosts the page. `registrar` and
 * `getHost` come from the IPC registry itself, so callers never repeat them.
 */
export type AutotestWorkbenchBridge = Pick<
  AutotestIpcDependencies,
  "service" | "view" | "openWindow" | "logger"
>;

function normalizeBounds(value: unknown): WorkbenchBounds | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const read = (key: string): number | null => {
    const candidate = raw[key];
    return typeof candidate === "number" && Number.isFinite(candidate)
      ? candidate
      : null;
  };
  const x = read("x");
  const y = read("y");
  const width = read("width");
  const height = read("height");
  if (x === null || y === null || width === null || height === null) return null;
  return { x, y, width, height };
}

/** The renderer's theme selection, or null when it sent nothing usable. */
function themeFrom(value: unknown): WorkbenchTheme | null {
  if (!value || typeof value !== "object") return null;
  const theme = (value as { theme?: unknown }).theme;
  return isWorkbenchTheme(theme) ? theme : null;
}

export function registerAutotestIpc({
  registrar,
  service,
  view,
  openWindow,
  getHost,
  logger,
}: AutotestIpcDependencies): void {
  const snapshot = (): AutotestWorkbenchSnapshot => {
    const state = service.state();
    return {
      status: state.status,
      // A port from a previous run is not an address: only a ready service has one.
      port: state.status === "ready" ? state.port : null,
      error: state.error,
    };
  };

  registrar.handle(IPC.invoke.autotestWorkbenchStatus, async () => snapshot());

  registrar.handle(IPC.invoke.autotestWorkbenchAttach, async (raw: unknown) => {
    // The surface is the only caller that knows the window's resolved theme; the
    // page cannot read it across processes.
    const theme = themeFrom(raw);
    if (theme) view.applyTheme(theme);
    const current = snapshot();
    // Where the page already is: a re-attach must not reset a navigated
    // workbench to its home page. The host-served page keeps its route across
    // engine restarts; `reload()` still forgets it on an explicit restart.
    const url = view.currentUrl(current.port) ?? AUTOTEST_UI_URL;
    const bounds = view.lastBounds();
    // A rect from an earlier visit still describes the pane: place the page as
    // soon as it is attachable instead of waiting for a resize event.
    if (current.status === "ready" && url && bounds) view.show(url, bounds);
    if (current.status === "failed") {
      logger?.app(
        "runtime",
        "warn",
        `[autotest] surface could not start the service: ${current.error}`,
      );
    }
    return current;
  });

  registrar.handleWithEvent(
    IPC.invoke.autotestWorkbenchBounds,
    async (_event, raw: unknown) => {
      const bounds = normalizeBounds(raw);
      if (!bounds) return;
      const port = service.state().port;
      const url = view.currentUrl(port) ?? AUTOTEST_UI_URL;
      if (service.state().status !== "ready" || !url) return;
      // `show` attaches when it is not attached yet, so the first measurement
      // after a start is also what puts the view on screen.
      view.show(url, bounds);
    },
  );

  registrar.handle(IPC.invoke.autotestWorkbenchDetach, async () => {
    view.hide();
  });

  registrar.handle(IPC.invoke.autotestWorkbenchRestart, async () => {
    await service.restart();
    // The page may have been loaded from a port the restarted service dropped.
    view.reload();
    return snapshot();
  });

  registrar.handle(IPC.invoke.autotestWorkbenchLocation, async () => ({
    path: view.location(),
  }));

  /**
   * Kept as an explicit refusal (ADR 0413 step D6): older shells may still send
   * one `/api/` read through this channel. There is no resident service behind
   * it, and quietly fetching a different origin would re-open the whole proxy.
   */
  registrar.handle(IPC.invoke.autotestWorkbenchFetch, async () => {
    throw new Error("[autotest] /api/ is gone; use autotestCall");
  });

  registrar.handleWithEvent(
    IPC.invoke.autotestWorkbenchNavigate,
    async (_event, raw: unknown) => {
      const path = (raw as { path?: unknown } | null)?.path;
      if (typeof path !== "string" || !path.startsWith("/")) return { path: view.location() };
      return { path: view.navigate(path) };
    },
  );

  registrar.handle(IPC.invoke.autotestWorkbenchOpenWindow, async () => {
    openWindow();
  });

  /**
   * AutoTest reads and writes answered by host-core instead of the engine's
   * loopback HTTP (ADR 0413 steps B and D). Reads and writes are two separate
   * keep-lists (`isAutotestHostMethod`), so this cannot become a general host
   * RPC for the renderer and a granted read never implies a write.
   */
  registrar.handle(
    IPC.invoke.autotestCall,
    async (payload: { method?: unknown; params?: unknown }) => {
      const method = typeof payload?.method === "string" ? payload.method : "";
      if (!isAutotestHostMethod(method)) {
        throw new Error(`[autotest] host method refused: ${method}`);
      }
      const host = getHost();
      if (!host) throw new Error("[autotest] host unavailable");
      const params =
        payload?.params && typeof payload.params === "object"
          ? (payload.params as Record<string, unknown>)
          : {};
      return host.call(method, params);
    },
  );

  /**
   * The workbench's knowledge exit (ADR 0482).
   *
   * Same host process, different surface: `knowledge.*` methods only, and the
   * scope is written here instead of read from the page, so external content
   * cannot reach the personal or client-project knowledge in `pi.sqlite`. The
   * project id still has to name a real AutoTest project; host-core validates it
   * as a single path segment before it can name a database.
   */
  registrar.handle(
    IPC.invoke.autotestKnowledgeCall,
    async (payload: { method?: unknown; params?: unknown }) => {
      const method = typeof payload?.method === "string" ? payload.method : "";
      if (!AUTOTEST_HOST_KNOWLEDGE_METHODS.has(method)) {
        throw new Error(`[autotest] knowledge method refused: ${method}`);
      }
      const host = getHost();
      if (!host) throw new Error("[autotest] host unavailable");
      const incoming =
        payload?.params && typeof payload.params === "object"
          ? (payload.params as Record<string, unknown>)
          : {};
      const projectId = typeof incoming.projectId === "string" ? incoming.projectId : "";
      if (!projectId) throw new Error("[autotest] knowledge needs a projectId");
      // The page's own `scope` is dropped: AutoTest knowledge is never personal
      // and never the client's project scope.
      return host.call(method, { ...incoming, scope: "autotest", projectId });
    },
  );
}

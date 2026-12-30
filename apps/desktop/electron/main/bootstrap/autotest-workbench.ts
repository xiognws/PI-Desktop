/**
 * The AutoTest workbench: its detached window (opened from the application menu
 * or from the AutoTest surface's own "open in its window" action) and the
 * surface view composited into the main window (ADR 0410).
 *
 * Extracted from the main-process facade, which had grown past its budget: one
 * window and one `WebContentsView` share a single lifecycle, so they read as a
 * unit of their own. The service and the main-window accessor stay injected —
 * main still decides when the interpreter starts, stops, and which window is
 * the parent of a dialog.
 */
import { app, BrowserWindow, WebContentsView } from "electron";
import { join } from "node:path";
import { catalogs, resolveLocale } from "@pi-desktop/i18n";
import { dialog } from "electron";
import { getModuleDirectory } from "../module-path";
import { trustViewSender } from "../ipc/trusted-sender";
import type { AutotestService } from "../../autotest/service";
import { recoverAutotestWorkbench } from "../../autotest/prompt";
import {
  createAutotestWindow,
  registerAutotestWorkbenchOpener,
  type AutotestWindowLike,
} from "../../autotest/window";
import { AutotestWorkbenchView, type WorkbenchViewLike } from "../../autotest/workbench-view";
import { AUTOTEST_UI_URL } from "../../autotest/ui-protocol";
import { installAutotestUiProtocol } from "../autotest-ui-protocol";

export type AutotestWorkbenchDeps = {
  service: AutotestService;
  getMainWindow: () => BrowserWindow | null;
  /** Receives the workbench's warnings; main prefixes them with its logger tag. */
  log: (message: string) => void;
};

export type AutotestWorkbench = {
  view: AutotestWorkbenchView;
  openWindow: () => void;
};

export function createAutotestWorkbench(deps: AutotestWorkbenchDeps): AutotestWorkbench {
  const { service, getMainWindow, log } = deps;

  // 页面改由主机托管（ADR 0413 的过渡态）：`autotest://app/…` 由本进程从服务目录
  // 的 `ui/dist` 里读，`/api/…` 由本进程转给引擎的 loopback 端口。页面仍是同源
  // 的整页 bundle，既有 fetch 一处不改；引擎不再需要给页面留一个 HTTP origin。
  installAutotestUiProtocol({
    resolveRoot: () => service.uiDistDir(),
    log: (message) => log(message),
  });

  // 独立工作台窗口：菜单项通过 registerAutotestWorkbenchOpener 触发。窗口加载同一
  // 个主机托管的地址，只挂最小 preload（「一段文本进输入框」）。
  let autotestWindow: AutotestWindowLike | null = null;
  // 同一时刻只允许一个「不可用」提示；重试期间不再叠对话框。
  let autotestPromptOpen = false;

  function autotestCatalog(): (typeof catalogs)[keyof typeof catalogs]["autotest"] {
    return catalogs[resolveLocale(app.getLocale())].autotest;
  }

  function focusOrCreateAutotestWindow(url: string): void {
    if (autotestWindow && !(autotestWindow.isDestroyed?.() ?? false)) {
      autotestWindow.focus?.();
      return;
    }
    const title = catalogs[resolveLocale(app.getLocale())].menu.autotestWorkbench;
    const created = createAutotestWindow({
      url,
      title,
      // 工作台是外部页面，只有这份最小 preload 把「一段文本进输入框」交出去。
      preload: join(getModuleDirectory(import.meta.url), "../preload/autotest.cjs"),
      createWindow: (options) => {
        const window = new BrowserWindow(options);
        // 窗口以 show:false 创建，加载完成再显示，避免白屏闪一下。
        window.once("ready-to-show", () => window.show());
        return window;
      },
      log: (message) => log(message),
    });
    created.on("closed", () => {
      autotestWindow = null;
    });
    autotestWindow = created;
  }

  /**
   * 服务没 ready 时给出可操作的提示，而不是只写日志。用户点「重试启动」就重启一次
   * 服务；重启后仍不就绪会带着失败原因再提示一次，由用户决定继续还是放弃。
   */
  async function promptAutotestUnavailable(snapshot: { status: string; error: string }): Promise<void> {
    if (autotestPromptOpen) return;
    autotestPromptOpen = true;
    try {
      await recoverAutotestWorkbench(
        {
          showMessageBox: (options) => {
            const parent = getMainWindow();
            return parent
              ? dialog.showMessageBox(parent, options)
              : dialog.showMessageBox(options);
          },
          state: () => service.state(),
          restart: () => service.restart(),
          onReady: () => {
            if (service.state().status === "ready") focusOrCreateAutotestWindow(AUTOTEST_UI_URL);
            else log("service reported ready but is not");
          },
          log,
        },
        autotestCatalog(),
        snapshot,
      );
    } finally {
      autotestPromptOpen = false;
    }
  }

  /**
   * Open the detached workbench window.
   *
   * Shared by the application menu and by the AutoTest surface's "open in its own
   * window" action — one path, so both report an unavailable service the same way.
   */
  function openAutotestWorkbenchWindow(): void {
    const snapshot = service.state();
    if (snapshot.status === "ready") {
      focusOrCreateAutotestWindow(AUTOTEST_UI_URL);
      return;
    }
    log(
      `workbench unavailable: ${snapshot.status}${snapshot.error ? ` (${snapshot.error})` : ""}`,
    );
    void promptAutotestUnavailable(snapshot);
  }

  registerAutotestWorkbenchOpener(openAutotestWorkbenchWindow);

  /*
   * The AutoTest *surface* shows the same page composited inside the main window
   * instead of in a window of its own (ADR 0410). The module owns one view and its
   * lifecycle; the renderer only measures the pane and says when to show it, since
   * a `WebContentsView` always paints above renderer content.
   */
  const autotestWorkbenchView = new AutotestWorkbenchView({
    addView: (view) => {
      const window = getMainWindow();
      if (!window || window.isDestroyed()) return;
      window.contentView.addChildView(view as unknown as WebContentsView);
    },
    removeView: (view) => {
      const window = getMainWindow();
      if (!window || window.isDestroyed()) return;
      window.contentView.removeChildView(view as unknown as WebContentsView);
    },
    zoomFactor: () => {
      const window = getMainWindow();
      return window && !window.isDestroyed() ? window.webContents.getZoomFactor() : 1;
    },
    createView: () => {
      const view = new WebContentsView({
        webPreferences: {
          // The page is the local FastAPI service, not our renderer: no Node, no
          // webview, and only the minimal preload that hands a text snippet over.
          preload: join(getModuleDirectory(import.meta.url), "../preload/autotest.cjs"),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webviewTag: false,
        },
      });
      // Named at creation, so this page owns exactly the capability its preload
      // exposes and no other pane inherits it (Wave 0.3).
      trustViewSender(view.webContents);
      return view as unknown as WorkbenchViewLike;
    },
    log: (message) => log(message),
  });
  app.once("will-quit", () => autotestWorkbenchView.reload());

  return { view: autotestWorkbenchView, openWindow: openAutotestWorkbenchWindow };
}

import { sidebarModuleVisible } from "@pi-desktop/shared";
import { useTranslation } from "react-i18next";
import { usePluginBrowseState } from "../features/plugins/browse-state";
import { useAppFeatures } from "../lib/app-features";
import {
  SidebarPluginEntries,
  useHasSidebarPluginEntries,
} from "../features/plugin-pages/SidebarPluginEntries";
import { useAppStore } from "../stores/app-store";
import { IconBookOpen, IconClock, IconNewSession, IconPlug, IconSettings, IconTarget } from "./icons";
import { cx } from "./ui";

/**
 * The sidebar's primary destinations, above the session lists: start a new
 * task, the Scheduled page, Knowledge, the plugin marketplace, Autotest, then
 * plugin pages. Labelled rows rather than footer icons, so each destination
 * reads without a tooltip.
 */
export function SidebarPrimaryNav({
  onNewTask,
  onBeforeNavigate,
}: {
  onNewTask: () => void;
  /** Dismiss sidebar-owned menus before the destination changes. */
  onBeforeNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const page = useAppStore((s) => s.page);
  const setPage = useAppStore((s) => s.setPage);
  const navBack = useAppStore((s) => s.navBack);
  const canNavBack = useAppStore((s) => s.canNavBack);
  const modules = useAppStore((s) => s.settings?.sidebarModules);
  const showNewTask = sidebarModuleVisible(modules, "newTask");
  const showScheduled = sidebarModuleVisible(modules, "scheduled");
  const showPluginMarket = sidebarModuleVisible(modules, "pluginMarket");
  // The Autotest workbench ships only in builds that bundle its service, so the
  // entry follows the build's resolved features, not a static default.
  const showAutotest = useAppFeatures()?.autotest === true;
  const showPluginEntries = useHasSidebarPluginEntries();
  const openPluginMarket = () => {
    usePluginBrowseState.getState().setTab("market");
    setPage("plugins");
  };

  // Hiding every built-in destination must not hide plugin entries.
  if (!showNewTask && !showScheduled && !showPluginMarket && !showAutotest && !showPluginEntries) {
    return null;
  }

  return (
    <nav className="sidebar-primary-nav" aria-label={t("nav.primary")}>
      {showNewTask && (
        <button
          type="button"
          className="sidebar-primary-item"
          data-nav="new-task"
          onClick={() => {
            onBeforeNavigate?.();
            onNewTask();
          }}
        >
          <IconNewSession size={15} aria-hidden />
          <span className="sidebar-primary-label">{t("nav.newTask")}</span>
        </button>
      )}
      {showScheduled && (
        <button
          type="button"
          className={cx("sidebar-primary-item", page === "scheduled" && "active")}
          data-nav="scheduled"
          aria-current={page === "scheduled" ? "page" : undefined}
          onClick={() => {
            onBeforeNavigate?.();
            setPage("scheduled");
          }}
        >
          <IconClock size={15} aria-hidden />
          <span className="sidebar-primary-label">{t("scheduled.title")}</span>
        </button>
      )}
      <button
        type="button"
        className={cx("sidebar-primary-item", page === "knowledge" && "active")}
        data-nav="knowledge"
        aria-current={page === "knowledge" ? "page" : undefined}
        onClick={() => {
          onBeforeNavigate?.();
          setPage("knowledge");
        }}
      >
        <IconBookOpen size={15} aria-hidden />
        <span className="sidebar-primary-label">{t("nav.knowledge")}</span>
      </button>
      {showPluginMarket && (
        <button
          type="button"
          className={cx("sidebar-primary-item", page === "plugins" && "active")}
          data-nav="plugins"
          aria-current={page === "plugins" ? "page" : undefined}
          onClick={() => {
            onBeforeNavigate?.();
            // A second activation returns to where the user came from.
            if (page === "plugins") {
              if (canNavBack()) navBack();
              else setPage("chat");
              return;
            }
            openPluginMarket();
          }}
        >
          <IconPlug size={15} aria-hidden />
          <span className="sidebar-primary-label">{t("nav.pluginMarket")}</span>
        </button>
      )}
      {showAutotest && (
        <button
          type="button"
          className={cx("sidebar-primary-item", page === "autotest" && "active")}
          data-nav="autotest"
          aria-current={page === "autotest" ? "page" : undefined}
          onClick={() => {
            onBeforeNavigate?.();
            if (page === "autotest") {
              if (canNavBack()) navBack();
              else setPage("chat");
              return;
            }
            setPage("autotest");
          }}
        >
          <IconTarget size={15} aria-hidden />
          <span className="sidebar-primary-label">{t("nav.autotest")}</span>
        </button>
      )}
      {showPluginEntries && <SidebarPluginEntries onBeforeNavigate={onBeforeNavigate} />}
    </nav>
  );
}

/** Footer: Settings on the left, the build/version chip on the right. */
export function SidebarFooter() {
  const { t } = useTranslation();
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const openSettings = useAppStore((s) => s.openSettings);
  const version = useAppStore((s) => s.version);
  const showBuildVersion = useAppStore((s) =>
    sidebarModuleVisible(s.settings?.sidebarModules, "buildVersion"),
  );
  const appVersion = version?.version || "";
  const buildLabel = appVersion ? `v${appVersion}` : t("nav.buildUnknown");

  return (
    <div className="sidebar-footer no-drag">
      <button
        type="button"
        className={cx("footer-settings", settingsOpen && "active")}
        data-nav="settings"
        aria-haspopup="dialog"
        aria-expanded={settingsOpen}
        onClick={() => openSettings()}
      >
        <IconSettings size={15} aria-hidden />
        <span>{t("nav.settings")}</span>
      </button>

      {showBuildVersion && (
        <span className="footer-build" data-nav="build">
          <span className="footer-build-version">{buildLabel}</span>
        </span>
      )}
    </div>
  );
}

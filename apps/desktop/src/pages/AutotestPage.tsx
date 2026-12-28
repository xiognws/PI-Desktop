import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AutotestWorkbenchSnapshot } from "@pi-desktop/shared";
import { Button } from "../components/ui";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";

const STATUS_POLL_MS = 1_500;

function resolvedTheme(): "light" | "dark" {
  const declared = document.documentElement.dataset.theme;
  if (declared === "light" || declared === "dark") return declared;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

type Gate = "checking" | "unavailable" | "available";

/**
 * First-class Autotest page. The workbench itself is a separate Vue/FastAPI
 * service rendered as a `WebContentsView`; main exposes attach/bounds/detach so
 * it can be embedded in a measured pane of this page without duplicating the
 * full-window surface shell (which carries its own sidebar and topbar).
 */
export function AutotestPage({ overlaysOpen }: { overlaysOpen: boolean }) {
  const { t } = useTranslation();
  const page = useAppStore((s) => s.page);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const [gate, setGate] = useState<Gate>("checking");
  const [snapshot, setSnapshot] = useState<AutotestWorkbenchSnapshot>({
    status: "stopped",
    port: null,
    error: "",
  });
  const [busy, setBusy] = useState(false);
  const paneRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .getFeatures()
      .then((features) => {
        if (cancelled) return;
        setGate(features.autotest ? "available" : "unavailable");
      })
      .catch(() => {
        if (!cancelled) setGate("unavailable");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // `attach()` can return `starting` before the service has a port, so poll main
  // for the snapshot that flips to `ready` and lets the view be positioned.
  useEffect(() => {
    if (gate !== "available") return;
    let cancelled = false;
    const read = () => {
      void api
        .autotestWorkbenchStatus()
        .then((next) => {
          if (!cancelled) setSnapshot(next);
        })
        .catch(() => undefined);
    };
    read();
    const timer = window.setInterval(read, STATUS_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [gate]);

  const measure = useCallback(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const rect = pane.getBoundingClientRect();
    void api
      .autotestWorkbenchBounds({
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      })
      .catch(() => undefined);
  }, []);

  // `WebContentsView` paints above renderer content: detach whenever this page
  // is not the active surface or a blocking overlay is open.
  const active = gate === "available" && page === "autotest" && !overlaysOpen && !settingsOpen;
  const attach = useCallback(async () => {
    setSnapshot(await api.autotestWorkbenchAttach({ theme: resolvedTheme() }));
  }, []);

  useEffect(() => {
    if (!active) {
      void api.autotestWorkbenchDetach().catch(() => undefined);
      return;
    }
    void attach().then(() => requestAnimationFrame(measure));
    return () => {
      void api.autotestWorkbenchDetach().catch(() => undefined);
    };
  }, [active, attach, measure, snapshot.status]);

  useEffect(() => {
    if (!active || snapshot.status !== "ready") return;
    const pane = paneRef.current;
    if (!pane || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [active, measure, snapshot.status]);

  const retry = async () => {
    setBusy(true);
    try {
      setSnapshot(await api.autotestWorkbenchRestart());
      requestAnimationFrame(measure);
    } catch {
      setSnapshot((prev) => ({ ...prev, status: "failed" }));
    } finally {
      setBusy(false);
    }
  };

  const openWindow = async () => {
    setBusy(true);
    try {
      await api.autotestWorkbenchOpenWindow();
    } finally {
      setBusy(false);
    }
  };

  const placeholder =
    gate === "checking" ? (
      <div className="autotest-pane-placeholder">
        <div className="autotest-pane-heading">{t("autotest.surface.startingTitle")}</div>
        <div className="autotest-pane-detail">{t("autotest.surface.startingDetail")}</div>
      </div>
    ) : gate === "unavailable" ? (
      <div className="autotest-pane-placeholder">
        <div className="autotest-pane-heading">{t("autotest.page.unavailableTitle")}</div>
        <div className="autotest-pane-detail">{t("autotest.page.unavailableDetail")}</div>
      </div>
    ) : snapshot.status === "ready" ? null : snapshot.status === "failed" ? (
      <div className="autotest-pane-placeholder">
        <div className="autotest-pane-heading">{t("autotest.surface.failedTitle")}</div>
        <div className="autotest-pane-detail">
          {snapshot.error || t("autotest.surface.failedDetail")}
        </div>
        <div className="autotest-pane-actions">
          <Button variant="secondary" disabled={busy} onClick={() => void retry()}>
            {t("autotest.surface.restart")}
          </Button>
          <Button variant="secondary" disabled={busy} onClick={() => void openWindow()}>
            {t("autotest.surface.openWindow")}
          </Button>
        </div>
      </div>
    ) : (
      <div className="autotest-pane-placeholder">
        <div className="autotest-pane-heading">{t("autotest.surface.startingTitle")}</div>
        <div className="autotest-pane-detail">{t("autotest.surface.startingDetail")}</div>
      </div>
    );

  return (
    <div className="autotest-page">
      <div className="autotest-page-header">
        <span className="autotest-page-title">{t("nav.autotest")}</span>
        {gate === "available" ? (
          <span className="autotest-page-status">
            {snapshot.status === "ready"
              ? t("autotest.surface.ready", { port: snapshot.port ?? "?" })
              : snapshot.status === "failed"
                ? t("autotest.surface.failed")
                : t("autotest.surface.starting")}
          </span>
        ) : null}
        {gate === "available" ? (
          <Button variant="ghost" disabled={busy} onClick={() => void openWindow()}>
            {t("autotest.surface.openWindow")}
          </Button>
        ) : null}
      </div>
      <div className="autotest-pane" ref={paneRef}>
        {placeholder}
      </div>
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import i18n from "i18next";
import type { SessionCheckpoint } from "@pi-workspace/shared";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { Button, OverlayBackdrop, portalOverlay } from "./ui";

/**
 * Rewind picker (ADR 0414).
 *
 * The points come from the kernel, which snapshots the transcript at the start
 * of every turn and keeps them in memory only. Nothing here promises otherwise:
 * the list is empty after a restart, and the hint says so.
 */
export function RewindDialog() {
  const open = useAppStore((s) => s.rewindDialogOpen);
  const setOpen = useAppStore((s) => s.setRewindDialogOpen);
  if (!open) return null;
  return <RewindSurface onClose={() => setOpen(false)} />;
}

function RewindSurface({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  useBlockingOverlay();
  const sessionId = useAppStore((s) => s.activeSessionId);
  // Pin the session the picker was opened for: a switch underneath it must not
  // rewind the conversation the user is now reading.
  const targetSessionId = useRef(sessionId);
  const target = targetSessionId.current;
  const isRunning = useAppStore((s) => s.isRunning);
  const showToast = useAppStore((s) => s.showToast);
  const [checkpoints, setCheckpoints] = useState<SessionCheckpoint[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelButton = useRef<HTMLButtonElement | null>(null);
  const dialog = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!target) {
      setCheckpoints([]);
      return;
    }
    api
      .checkpoints({ sessionId: target })
      .then((result) => {
        if (cancelled) return;
        const list = [...(result.checkpoints ?? [])].reverse();
        setCheckpoints(list);
        setSelected(list[0]?.id ?? null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setCheckpoints([]);
        setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [target]);

  useEffect(() => {
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = window.requestAnimationFrame(() => cancelButton.current?.focus());
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = dialog.current?.querySelectorAll<HTMLButtonElement>(
        "button:not([disabled])",
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const activeIndex = Array.from(focusable).indexOf(
        document.activeElement as HTMLButtonElement,
      );
      if (event.shiftKey && activeIndex <= 0) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (activeIndex === -1 || activeIndex === focusable.length - 1)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKeyDown);
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [onClose]);

  const confirm = useCallback(async () => {
    if (!target || !selected || busy || isRunning) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.rewind({ sessionId: target, checkpointId: selected });
      showToast(t("rewind.done", { count: result.discardedMessages }), { sessionId: target });
      onClose();
      // The store's own reload is what redraws the transcript; skip it when the
      // user has already moved to another conversation.
      const state = useAppStore.getState();
      if (state.activeSessionId === target) {
        await state.selectSession(target, { record: false });
      }
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, [busy, isRunning, onClose, selected, showToast, t, target]);

  const time = new Intl.DateTimeFormat(i18n.language, {
    hour: "2-digit",
    minute: "2-digit",
  });

  return portalOverlay(
    <OverlayBackdrop
      className="overlay rewind-dialog-overlay"
      role="presentation"
      onClick={onClose}
    >
      <div
        ref={dialog}
        className="dialog rewind-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rewind-dialog-title"
        aria-describedby="rewind-dialog-hint"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="rewind-dialog-head">
          <h2 id="rewind-dialog-title">{t("rewind.title")}</h2>
          <p id="rewind-dialog-hint">{t("rewind.hint")}</p>
        </div>
        <div className="rewind-dialog-list" role="listbox" aria-label={t("rewind.title")}>
          {checkpoints === null ? (
            <p className="rewind-dialog-empty">{t("rewind.loading")}</p>
          ) : checkpoints.length === 0 ? (
            <p className="rewind-dialog-empty">{t("rewind.empty")}</p>
          ) : (
            checkpoints.map((checkpoint) => (
              <button
                key={checkpoint.id}
                type="button"
                role="option"
                aria-selected={checkpoint.id === selected}
                className={`rewind-dialog-row${checkpoint.id === selected ? " is-selected" : ""}`}
                onClick={() => setSelected(checkpoint.id)}
                disabled={busy}
              >
                <span className="rewind-dialog-row-time">
                  {time.format(new Date(checkpoint.atMs))}
                </span>
                <span className="rewind-dialog-row-label">{checkpoint.label}</span>
                <span className="rewind-dialog-row-count">
                  {t("rewind.messageCount", { count: checkpoint.messages })}
                </span>
              </button>
            ))
          )}
        </div>
        {error ? <p className="rewind-dialog-error">{error}</p> : null}
        {isRunning ? <p className="rewind-dialog-error">{t("rewind.turnRunning")}</p> : null}
        <p className="rewind-dialog-files">{t("rewind.filesNote")}</p>
        <div className="rewind-dialog-actions">
          <Button ref={cancelButton} type="button" variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            type="button"
            variant="primary"
            onClick={() => void confirm()}
            disabled={!selected || busy || isRunning}
          >
            {busy ? t("rewind.working") : t("rewind.confirm")}
          </Button>
        </div>
      </div>
    </OverlayBackdrop>,
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { Button, OverlayBackdrop, Textarea, portalOverlay } from "./ui";

/**
 * Side question panel (ADR 0416).
 *
 * `/btw` asks the user's own question, `/recap` asks "where are we". Both read
 * the conversation and neither joins it: the kernel answers from the words it
 * already has, so the next turn's window is exactly as large as it was.
 */
export function SideQuestionPanel() {
  const kind = useAppStore((s) => s.sideQuestionKind);
  const setKind = useAppStore((s) => s.setSideQuestionKind);
  if (!kind) return null;
  return <SideQuestionSurface kind={kind} onClose={() => setKind(null)} />;
}

function SideQuestionSurface({
  kind,
  onClose,
}: {
  kind: "question" | "recap";
  onClose: () => void;
}) {
  const { t } = useTranslation();
  useBlockingOverlay();
  const sessionId = useAppStore((s) => s.activeSessionId);
  const targetSessionId = useRef(sessionId);
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const closeButton = useRef<HTMLButtonElement | null>(null);
  const dialog = useRef<HTMLDivElement | null>(null);

  const ask = useCallback(
    async (text: string) => {
      const target = targetSessionId.current;
      if (!target || busy) return;
      setBusy(true);
      setError(null);
      setAnswer(null);
      try {
        const result = await api.sideQuestion({
          sessionId: target,
          question: text,
          kind,
        });
        setAnswer(result.text?.trim() ? result.text : t("sideQuestion.empty"));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [busy, kind, t],
  );

  // A recap has its own question, so it runs as soon as the panel opens.
  useEffect(() => {
    if (kind === "recap") void ask("");
  }, [kind, ask]);

  useEffect(() => {
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // The textarea autofocuses itself; a recap has nothing to type, so focus
    // lands on the button that dismisses it.
    const frame = window.requestAnimationFrame(() => {
      if (kind !== "question") closeButton.current?.focus();
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = dialog.current?.querySelectorAll<HTMLElement>(
        "button:not([disabled]), textarea:not([disabled])",
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const activeIndex = Array.from(focusable).indexOf(document.activeElement as HTMLElement);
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
  }, [kind, onClose]);

  const title = kind === "recap" ? t("sideQuestion.recapTitle") : t("sideQuestion.title");

  return portalOverlay(
    <OverlayBackdrop
      className="overlay side-question-overlay"
      role="presentation"
      onClick={onClose}
    >
      <div
        ref={dialog}
        className="dialog side-question-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="side-question-title"
        aria-describedby="side-question-hint"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="side-question-head">
          <h2 id="side-question-title">{title}</h2>
          <p id="side-question-hint">{t("sideQuestion.hint")}</p>
        </div>
        {kind === "question" ? (
          <div className="side-question-ask">
            <Textarea
              autoFocus
              rows={3}
              value={question}
              placeholder={t("sideQuestion.placeholder")}
              aria-label={t("sideQuestion.placeholder")}
              onChange={(event) => setQuestion(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void ask(question);
                }
              }}
            />
          </div>
        ) : null}
        <div className="side-question-answer" aria-live="polite">
          {busy ? (
            <p className="side-question-status">{t("sideQuestion.busy")}</p>
          ) : error ? (
            <p className="side-question-error">{error}</p>
          ) : answer !== null ? (
            <p className="side-question-text">{answer}</p>
          ) : null}
        </div>
        <div className="side-question-actions">
          <Button ref={closeButton} type="button" variant="ghost" onClick={onClose}>
            {t("common.close")}
          </Button>
          {kind === "question" ? (
            <Button
              type="button"
              variant="primary"
              disabled={busy || question.trim().length === 0}
              onClick={() => void ask(question)}
            >
              {busy ? t("sideQuestion.working") : t("sideQuestion.ask")}
            </Button>
          ) : (
            <Button
              type="button"
              variant="primary"
              disabled={busy}
              onClick={() => void ask("")}
            >
              {busy ? t("sideQuestion.working") : t("sideQuestion.again")}
            </Button>
          )}
        </div>
      </div>
    </OverlayBackdrop>,
  );
}

import { useTranslation } from "react-i18next";
import { annotationPrompt, type Annotation } from "@pi-workspace/shared";
import { composerDraftBridge } from "./plugins/draft-bridge";
import { elementsForSession, useElementAnnotations } from "./element-annotations-store";

/**
 * The elements this session has pointed at (G14, ADR 0423).
 *
 * They stay here after the message is sent, because the same element usually comes
 * back: fixed, then checked, then asked about again. Clicking one puts its context
 * block back into the draft; the × forgets it.
 */
export function ElementAnnotationStrip({ sessionId }: { sessionId?: string }) {
  const { t } = useTranslation();
  const elements = useElementAnnotations((state) => elementsForSession(state, sessionId));
  const forget = useElementAnnotations((state) => state.forget);
  const clear = useElementAnnotations((state) => state.clear);
  if (!sessionId || elements.length === 0) return null;

  return (
    <div className="element-annotation-strip" role="group" aria-label={t("chat.elementAnnotations.title")}>
      {elements.map((annotation) => (
        <span className="element-annotation-chip" key={`${annotation.url}::${annotation.selector}`}>
          <button
            type="button"
            className="element-annotation-insert"
            title={`${annotation.selector}${annotation.text ? ` — ${annotation.text}` : ""}`}
            onClick={() => composerDraftBridge.insertText(annotationPrompt(annotation))}
          >
            <span className="element-annotation-tag">{annotation.tag}</span>
            <span className="element-annotation-label">{annotation.label}</span>
          </button>
          <button
            type="button"
            className="element-annotation-forget"
            aria-label={t("chat.elementAnnotations.forget", { element: annotation.label })}
            onClick={() => forget(sessionId, annotation as Annotation)}
          >
            ×
          </button>
        </span>
      ))}
      <button
        type="button"
        className="element-annotation-clear"
        onClick={() => clear(sessionId)}
      >
        {t("chat.elementAnnotations.clear")}
      </button>
    </div>
  );
}

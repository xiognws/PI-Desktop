/**
 * The card a transcript file reference opens in place, and the provider that
 * hosts it for a transcript pane. The request contract lives in
 * `lib/transcript-file-preview.ts` so the shared opener can consult it without
 * importing this renderer.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import type { FsReadResult } from "@pi-workspace/shared";
import { portalToBody } from "../../../lib/portal-visibility";
import { api } from "../../../lib/api";
import { fileDirOf } from "../../../lib/chat-links";
import {
  TranscriptPreviewContext,
  type TranscriptPreviewApi,
  type TranscriptPreviewRequest,
} from "../../../lib/transcript-file-preview";
import { useOpenChatFileRef } from "../../../hooks/use-preview-target";
import { Markdown } from "../../../components/Markdown";
import { TooltipButton } from "../../../components/ui";
import { HighlightedCodeText } from "../../../components/workpanel/HighlightedCodeText";
import { IconClose, IconExternal, IconFileText } from "../../../components/icons";
import {
  CARD_MAX_WIDTH,
  placePreviewCard,
} from "../../../lib/preview-card-placement";

/**
 * Mount once per transcript pane. Rows anywhere below it can open the in-place
 * card; references outside a transcript read the inert default and keep their
 * existing side-panel destination.
 */
export function TranscriptPreviewProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<TranscriptPreviewRequest | null>(null);
  const open = useCallback(
    (next: TranscriptPreviewRequest) => setRequest(next),
    [],
  );
  const close = useCallback(() => setRequest(null), []);
  const value = useMemo<TranscriptPreviewApi>(
    () => ({ available: true, open }),
    [open],
  );
  return (
    <TranscriptPreviewContext.Provider value={value}>
      {children}
      {request ? <TranscriptPreviewCard request={request} onClose={close} /> : null}
    </TranscriptPreviewContext.Provider>
  );
}

type CardState =
  | { phase: "loading" }
  | { phase: "ready"; file: FsReadResult }
  | { phase: "error" };

function isMarkdownPath(path: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(path);
}

/** Display name for the card header: the leaf, not the whole path. */
function leafName(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "");
  return normalized.slice(normalized.lastIndexOf("/") + 1) || path;
}

export function TranscriptPreviewCard({
  request,
  onClose,
}: {
  request: TranscriptPreviewRequest;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const openFileRef = useOpenChatFileRef();
  const [state, setState] = useState<CardState>({ phase: "loading" });
  const [placement, setPlacement] = useState<{
    top: number;
    left: number;
    width: number;
    maxHeight: number;
  } | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const requestId = useRef(0);

  // Read through the same host call the side panel uses, guarded so a read
  // that lands after the card moved cannot paint another file's bytes.
  useEffect(() => {
    const id = ++requestId.current;
    setState({ phase: "loading" });
    void api
      .fsRead(request.path, request.mimeType, undefined)
      .then((file) => {
        if (id === requestId.current) setState({ phase: "ready", file });
      })
      .catch(() => {
        if (id === requestId.current) setState({ phase: "error" });
      });
    return () => {
      requestId.current += 1;
    };
  }, [request.path, request.mimeType]);

  // Measure once the content has a size, then clamp against the live anchor.
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    const measure = () => {
      const anchor = request.anchor?.getBoundingClientRect();
      if (!anchor) {
        setPlacement(null);
        return;
      }
      const height = card.getBoundingClientRect().height;
      setPlacement(
        placePreviewCard(
          anchor,
          height,
          { width: window.innerWidth, height: window.innerHeight },
        ),
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(card);
    return () => observer.disconnect();
  }, [request.anchor, state.phase]);

  // Scroll the referenced line into view once the code lands.
  useEffect(() => {
    if (state.phase !== "ready" || request.line == null) return;
    const frame = requestAnimationFrame(() => {
      bodyRef.current
        ?.querySelector(`[data-line="${request.line}"]`)
        ?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [state.phase, request.line]);

  // Dismiss on Escape, an outside press, or the conversation moving underneath.
  // The transcript remounts rows as it scrolls, so a card tied to an anchor the
  // user scrolled away from closes instead of drifting over unrelated content.
  useEffect(() => {
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (target && cardRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    const dismiss = () => onClose();
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [onClose]);

  // Return focus to the reference that opened the card when it closes.
  useEffect(() => {
    const anchor = request.anchor;
    return () => {
      if (anchor && anchor.isConnected) anchor.focus({ preventScroll: true });
    };
  }, [request.anchor]);

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
  }, []);

  const openInPanel = () => {
    onClose();
    openFileRef(request.path, request.baseDir, request.mimeType, {
      line: request.line,
      column: request.column,
      destination: "panel",
    });
  };

  const name = leafName(request.path);
  const style = placement
    ? {
        top: `${placement.top}px`,
        left: `${placement.left}px`,
        width: `${placement.width}px`,
        maxHeight: `${placement.maxHeight}px`,
      }
    : { top: "-9999px", left: "-9999px", width: `${CARD_MAX_WIDTH}px` };

  return portalToBody(
    <div
      ref={cardRef}
      className="transcript-file-preview"
      role="dialog"
      aria-label={t("chat.filePreview")}
      data-phase={state.phase}
      style={style}
    >
      <header className="transcript-file-preview-head">
        <IconFileText size={14} aria-hidden />
        <span className="transcript-file-preview-name" title={request.path}>
          {name}
        </span>
        <TooltipButton
          type="button"
          className="icon-btn icon-btn-square"
          tooltip={t("chat.previewFile")}
          ariaLabel={t("chat.previewFile")}
          onClick={openInPanel}
        >
          <IconExternal size={14} />
        </TooltipButton>
        <TooltipButton
          ref={closeRef}
          type="button"
          className="icon-btn icon-btn-square"
          tooltip={t("common.close")}
          ariaLabel={t("common.close")}
          onClick={onClose}
        >
          <IconClose size={14} />
        </TooltipButton>
      </header>
      <div
        ref={bodyRef}
        className="transcript-file-preview-body"
        data-kind={state.phase === "ready" ? state.file.kind : undefined}
      >
        {state.phase === "loading" ? (
          <div className="file-tree-note">{t("panel.files.loading")}</div>
        ) : state.phase === "error" ? (
          <div className="file-tree-note">{t("panel.files.error")}</div>
        ) : state.file.kind === "text" &&
          isMarkdownPath(request.path) &&
          request.line === undefined ? (
          <div className="transcript-file-preview-markdown prose-chat">
            <Markdown
              source={state.file.content ?? ""}
              baseDir={fileDirOf(request.path)}
            />
          </div>
        ) : state.file.kind === "text" ? (
          <HighlightedCodeText
            path={request.path}
            content={state.file.content ?? ""}
          />
        ) : state.file.kind === "image" ? (
          <div className="file-viewer-image">
            <img src={state.file.dataUrl} alt={name} />
          </div>
        ) : (
          <div className="file-tree-note">
            {state.file.kind === "tooLarge"
              ? t("panel.files.tooLarge")
              : t("panel.files.binary")}
          </div>
        )}
      </div>
    </div>,
  );
}

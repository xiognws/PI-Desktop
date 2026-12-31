import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import type { ProjectSearchResult } from "@pi-desktop/shared";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { IconClose, IconSearch } from "./icons";
import { Input, OverlayBackdrop, TooltipButton } from "./ui";

/**
 * Quiet period before a keystroke is trusted as a query.
 *
 * Every character starts a filesystem walk in the host, so typing "terminal"
 * would otherwise walk the tree eight times and render seven answers nobody
 * reads. The delay is short enough that the result still feels tied to typing.
 */
const TYPING_DELAY_MS = 180;

/** Context lines kept on each side of a hit, matching the overlay's density. */
const CONTEXT_LINES = 2;

type Row = {
  key: string;
  path: string;
  absolutePath: string;
  lineNumber: number;
  lineText: string;
  ranges: { start: number; end: number }[];
  contextBefore: string[];
  contextAfter: string[];
};

type SearchState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "done"; result: ProjectSearchResult }
  | { status: "failed"; message: string };

/**
 * Ask the shell to show the workspace search overlay.
 *
 * The overlay is mounted once, near the app shell, so the shortcut only needs
 * to announce intent. A modal already on screen keeps the key for itself: the
 * user is typing into something, and stealing `Mod+F` from it would be wrong.
 */
export function openWorkspaceFind(event: KeyboardEvent) {
  if (event.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
  event.preventDefault();
  window.dispatchEvent(new Event("find-in-workspace"));
}

export function WorkspaceSearchDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  // Mounted only while shown: the query, the results and the in-flight request
  // all belong to one showing, and reopening should start from a clean slate.
  return open ? <OpenWorkspaceSearch onClose={onClose} /> : null;
}

function OpenWorkspaceSearch({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const sessionId = useAppStore((s) => s.activeSessionId);
  const [query, setQuery] = useState("");
  const [state, setState] = useState<SearchState>({ status: "idle" });
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const ticket = useRef(0);

  useEffect(() => {
    const trimmed = query.trim();
    // Bumping the ticket invalidates any answer still in flight for an older
    // query, so clearing the box can never be overwritten by a late result.
    if (!trimmed) {
      ticket.current += 1;
      setState({ status: "idle" });
      setActive(0);
      return;
    }
    if (!sessionId) {
      // Not a failure, a missing precondition: the host resolves the search
      // root from the session, so without one there is nowhere to look.
      setState({ status: "failed", message: t("workspaceSearch.noSession") });
      return;
    }
    setState({ status: "loading" });
    const mine = ++ticket.current;
    const timer = window.setTimeout(() => {
      void api
        .projectSearch({ sessionId, query: trimmed, contextLines: CONTEXT_LINES })
        .then((result) => {
          if (mine !== ticket.current) return;
          setState({ status: "done", result });
          setActive(0);
        })
        .catch((error: unknown) => {
          if (mine !== ticket.current) return;
          setState({
            status: "failed",
            message: error instanceof Error ? error.message : String(error),
          });
        });
    }, TYPING_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [query, sessionId, t]);

  const rows = useMemo<Row[]>(() => {
    if (state.status !== "done") return [];
    return state.result.files.flatMap((file) =>
      file.matches.map((match) => ({
        key: `${file.path}:${match.lineNumber}`,
        path: file.path,
        absolutePath: file.absolutePath,
        lineNumber: match.lineNumber,
        lineText: match.lineText,
        ranges: match.ranges,
        contextBefore: match.contextBefore,
        contextAfter: match.contextAfter,
      })),
    );
  }, [state]);

  const openRow = useCallback(
    (row: Row) => {
      // Opening is best-effort: a file can be deleted between the walk and the
      // click, and that is not worth an error dialog over a search overlay.
      void api.fsOpen(row.absolutePath, undefined, sessionId ?? undefined).catch(() => {});
      onClose();
    },
    [onClose, sessionId],
  );

  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>(`[data-row="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // An IME composition commits with Enter; acting on it would open a file
    // while the user is still choosing characters.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (!rows.length) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((current) => (current + 1) % rows.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((current) => (current - 1 + rows.length) % rows.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = rows[active];
      if (row) openRow(row);
    }
  };

  const label = t("workspaceSearch.label");
  const status =
    state.status === "loading"
      ? t("common.loading")
      : state.status === "done"
        ? `${rows.length}/${state.result.matchCount}`
        : "";

  return (
    <OverlayBackdrop className="search-overlay" onClick={onClose}>
      <div
        className="search-dialog workspace-search"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onKeyDown={onKeyDown}
      >
        <div className="search-input-row">
          <IconSearch size={14} aria-hidden />
          <Input
            ref={input}
            autoFocus
            aria-label={label}
            placeholder={t("workspaceSearch.placeholder")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <span role="status">{status}</span>
          <TooltipButton
            className="icon-btn"
            ariaLabel={t("common.close")}
            tooltip={t("common.close")}
            onClick={onClose}
          >
            <IconClose size={15} aria-hidden />
          </TooltipButton>
        </div>
        <div className="search-results" ref={list} role="listbox" aria-label={label}>
          {state.status === "idle" && (
            <div className="search-empty" role="status">
              {t("workspaceSearch.hint")}
            </div>
          )}
          {state.status === "failed" && (
            <div className="search-empty" role="alert">
              {state.message}
            </div>
          )}
          {state.status === "done" && rows.length === 0 && (
            <div className="search-empty" role="status">
              {t("workspaceSearch.empty")}
            </div>
          )}
          {rows.map((row, index) => (
            <button
              key={row.key}
              type="button"
              role="option"
              aria-selected={index === active}
              data-row={index}
              className={`workspace-search-hit${index === active ? " is-active" : ""}`}
              onMouseEnter={() => setActive(index)}
              onClick={() => openRow(row)}
            >
              <span className="workspace-search-file">
                {row.path}
                <span className="workspace-search-line">:{row.lineNumber}</span>
              </span>
              {row.contextBefore.length > 0 && (
                <span className="workspace-search-context">
                  {row.contextBefore.join(" ")}
                </span>
              )}
              <span className="workspace-search-text">
                <Highlighted text={row.lineText} ranges={row.ranges} />
              </span>
              {row.contextAfter.length > 0 && (
                <span className="workspace-search-context">
                  {row.contextAfter.join(" ")}
                </span>
              )}
            </button>
          ))}
          {state.status === "done" && state.result.truncated && (
            <div className="search-empty" role="status">
              {t("workspaceSearch.truncated")}
            </div>
          )}
        </div>
      </div>
    </OverlayBackdrop>
  );
}

/**
 * The hit line with its matches wrapped.
 *
 * `ranges` are UTF-16 offsets, which is what a JavaScript string slices by; the
 * host converts them from its own byte offsets for exactly this reason.
 */
function Highlighted({
  text,
  ranges,
}: {
  text: string;
  ranges: { start: number; end: number }[];
}): ReactNode {
  if (!ranges.length) return text;
  const parts: ReactNode[] = [];
  let consumed = 0;
  ranges.forEach((range, index) => {
    if (range.start > consumed) parts.push(text.slice(consumed, range.start));
    parts.push(<mark key={index}>{text.slice(range.start, range.end)}</mark>);
    consumed = range.end;
  });
  if (consumed < text.length) parts.push(text.slice(consumed));
  return parts;
}

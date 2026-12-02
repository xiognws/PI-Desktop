import { useMemo, useSyncExternalStore } from "react";
import { languageForFilePath } from "../../lib/file-language";
import {
  ensureLang,
  getHighlightVersion,
  resolveLang,
  subscribeHighlighter,
  themeForMode,
  tokenizeIncremental,
  type LineCache,
} from "../../lib/shiki";

/** Lines past this cap render as plain text so a huge file cannot stall paint. */
export const VIEWER_LINE_CAP = 5000;

export function useThemeMode(): "light" | "dark" {
  return useSyncExternalStore(
    (notify) => {
      const observer = new MutationObserver(notify);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
      return () => observer.disconnect();
    },
    () => (document.documentElement.dataset.theme === "light" ? "light" : "dark"),
  );
}

/**
 * Shiki-highlighted source with a per-line wrapper carrying `data-line`, so a
 * positioned reference can scroll to its line. Shared by the work panel's file
 * viewer and the transcript's in-place preview card.
 */
export function HighlightedCodeText({
  path,
  content,
  preClassName = "file-viewer-code",
}: {
  path: string;
  content: string;
  preClassName?: string;
}) {
  const mode = useThemeMode();
  const highlightVersion = useSyncExternalStore(
    subscribeHighlighter,
    getHighlightVersion,
  );
  const lang = useMemo(() => resolveLang(languageForFilePath(path) ?? ""), [path]);
  const lines = useMemo(() => content.split("\n"), [content]);
  const capped = lines.length > VIEWER_LINE_CAP;
  const visible = useMemo(
    () => (capped ? lines.slice(0, VIEWER_LINE_CAP).join("\n") : content),
    [capped, lines, content],
  );

  const tokens = useMemo<LineCache | null>(() => {
    void highlightVersion;
    if (!lang) return null;
    ensureLang(lang);
    return tokenizeIncremental(null, visible, lang, themeForMode(mode));
  }, [lang, visible, mode, highlightVersion]);

  return (
    <pre className={preClassName}>
      {tokens
        ? tokens.tokens.map((row, i) => (
            <div className="file-viewer-line" data-line={i + 1} key={i}>
              {row.length === 0
                ? "\n"
                : row.map((token, j) => (
                    <span key={j} style={{ color: token.color }}>
                      {token.content}
                    </span>
                  ))}
            </div>
          ))
        : visible.split("\n").map((line, i) => (
            <div className="file-viewer-line" data-line={i + 1} key={i}>
              {line || "\n"}
            </div>
          ))}
      {capped && <div className="file-viewer-cap">…</div>}
    </pre>
  );
}

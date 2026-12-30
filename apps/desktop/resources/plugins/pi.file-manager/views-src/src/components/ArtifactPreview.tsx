import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Base } from "../lib/appearance";
import type { CopyKey, Locale, T } from "../i18n";
import { invoke } from "../lib/bridge";
import { compareLines, readVersion, type Artifact, type Preview } from "../lib/sessionArtifacts";
import type { ArtifactStatus } from "../lib/artifactTree";
import { createEditor, type EditorHandle } from "../lib/editor";
import { MarkdownPreview } from "../lib/markdown";
import { csvDelimiterOf, isWorkbook, MODE_LABEL, resolveViewer, type ViewerMode } from "../lib/viewers";
import { baseNameOf, formatSize } from "../lib/format";
import { gitColor, gitGlyph } from "../lib/git";
import { FileIcon } from "../lib/fileIcons";
import { CsvTable } from "./CsvTable";
import { JsonTree } from "./JsonTree";
import { ImageView } from "./ImageView";
import { MediaPlayer } from "./MediaPlayer";
import { PdfView } from "./PdfView";
import { IconButton } from "./IconButton";
import { ContentBar, Segmented } from "./Workbench";

type Props = {
  t: T;
  locale: Locale;
  base: Base;
  sessionId: string;
  item: Artifact;
  previous?: Artifact;
  versions: Artifact[];
  status: ArtifactStatus;
  displayPath: string;
  tablePageSize: number;
  onTablePageSize: (size: number) => void;
  onSelectVersion: (versionId: string) => void;
  onLink: (url: string) => void;
};

const REASON_KEYS: Record<string, CopyKey> = {
  tooLarge: "artifactLarge",
  quotaExceeded: "artifactQuota",
  captureLimit: "artifactLimit",
  previewLimit: "artifactPreviewLimit",
  binary: "artifactBinary",
  exists: "artifactExists",
  saveFailed: "artifactSaveFailed",
  notFound: "artifactMissing",
  missingOrChanged: "artifactMissing",
};

function reason(code: string, t: T): string {
  return t(REASON_KEYS[code] ?? "artifactError");
}

/** Read-only CodeMirror preview; reuses the file editor's theme and language support. */
function ArtifactSource({ text, filePath, base, label }: { text: string; filePath: string; base: Base; label: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const handleRef = useRef<EditorHandle | null>(null);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const handle = createEditor(host, { base, onDocChanged() {}, onSave() {}, wrap: true });
    handleRef.current = handle;
    return () => {
      handleRef.current = null;
      handle.destroy();
    };
    // The editor is created once; base and document changes reconfigure it in place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useLayoutEffect(() => {
    handleRef.current?.setBase(base);
  }, [base]);
  useLayoutEffect(() => {
    handleRef.current?.setDocument(text, filePath, true);
  }, [text, filePath]);
  return <div ref={hostRef} className="art-source-host" aria-label={label} />;
}

type DiffLine = { kind: "add" | "remove" | "same"; text: string };

function ArtifactDiff({ lines, t }: { lines: DiffLine[]; t: T }) {
  const added = lines.filter(line => line.kind === "add").length;
  const deleted = lines.filter(line => line.kind === "remove").length;
  return (
    <div className="diff-pane art-diff-pane">
      <div className="diff-bar">
        <span className="tabular-nums" style={{ color: "var(--git-added)" }}>+{added}</span>
        <span className="tabular-nums" style={{ color: "var(--git-deleted)" }}>−{deleted}</span>
        <span className="diff-base">{t("artifactCompare")}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="diff-hunk" role="group" aria-label={t("artifactCompare")}>
          {lines.map((line, index) => {
            const kind = line.kind === "add" ? "add" : line.kind === "remove" ? "del" : "ctx";
            return (
              <div className={`diff-line diff-line-${kind}`} key={index}>
                <span className="diff-sign" aria-hidden="true">
                  {kind === "add" ? "+" : kind === "del" ? "−" : " "}
                </span>
                <span className="diff-text">{line.text || " "}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function ArtifactContent({
  t, locale, base, sessionId, item, previous, versions, status, displayPath,
  tablePageSize, onTablePageSize, onSelectVersion, onLink,
}: Props) {
  const [snapshot, setSnapshot] = useState<Preview>();
  const [older, setOlder] = useState<Preview>();
  const [compare, setCompare] = useState(false);
  const [mode, setMode] = useState<ViewerMode | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const viewer = useMemo(
    () => (isWorkbook(item.path) ? null : resolveViewer(item.path, { mdPreview: true, csvTable: true, jsonTree: true })),
    [item.path],
  );
  const activeMode = viewer ? (mode && viewer.modes.includes(mode) ? mode : viewer.mode) : "source";

  useEffect(() => {
    setCompare(false);
    setNotice("");
    setMode(null);
  }, [item.versionId]);

  useEffect(() => {
    let current = true;
    setSnapshot(undefined);
    if (item.unavailable) {
      setSnapshot({ unavailable: item.unavailable });
      return () => { current = false; };
    }
    readVersion(sessionId, item.versionId, item.path).then(
      value => { if (current) setSnapshot(value); },
      () => { if (current) setSnapshot({ unavailable: "error" }); },
    );
    return () => { current = false; };
  }, [sessionId, item.versionId, item.path, item.unavailable]);

  useEffect(() => {
    if (!compare || !previous) {
      setOlder(undefined);
      return;
    }
    let current = true;
    setOlder(undefined);
    if (previous.unavailable) {
      setOlder({ unavailable: previous.unavailable });
      return () => { current = false; };
    }
    readVersion(sessionId, previous.versionId, previous.path).then(
      value => { if (current) setOlder(value); },
      () => { if (current) setOlder({ unavailable: "error" }); },
    );
    return () => { current = false; };
  }, [compare, previous?.versionId, previous?.path, previous?.unavailable, sessionId]);

  const act = async (action: "reveal" | "saveAs") => {
    setBusy(true);
    setNotice("");
    try {
      const result = await invoke<{ saved?: boolean; revealed?: boolean; unavailable?: string }>(`session.artifacts.${action}`, {
        expectedSessionId: sessionId,
        versionId: item.versionId,
      });
      if (result.unavailable) {
        setNotice(action === "reveal" ? t("artifactOriginalMissing") : reason(result.unavailable, t));
      } else if (result.saved) {
        setNotice(t("artifactSaved"));
      }
    } catch {
      setNotice(t("artifactError"));
    } finally {
      setBusy(false);
    }
  };

  const showCompare = Boolean(previous) && snapshot !== undefined && "text" in snapshot;

  const renderMessage = (message: string) => (
    <div className="art-preview-message" role="status">{message}</div>
  );

  const renderPreview = () => {
    if (snapshot === undefined) return renderMessage(t("loading"));
    if ("unavailable" in snapshot) return renderMessage(reason(snapshot.unavailable, t));
    if (compare) {
      if (older === undefined) return renderMessage(t("loading"));
      if ("unavailable" in older) return renderMessage(reason(older.unavailable, t));
      if (!("text" in snapshot) || !("text" in older)) return renderMessage(t("artifactDiffLimit"));
      const diff = compareLines(older.text, snapshot.text);
      if (!diff) return renderMessage(t("artifactDiffLimit"));
      return <ArtifactDiff lines={diff} t={t} />;
    }
    if ("text" in snapshot) {
      if (!snapshot.text) return renderMessage(t("artifactEmptyFile"));
      if (viewer && activeMode === "markdown") {
        return (
          <div className="md-scroll">
            <div className="md-body">
              <MarkdownPreview text={snapshot.text} base={base} onLink={onLink} />
            </div>
          </div>
        );
      }
      if (viewer && activeMode === "table") {
        return (
          <CsvTable
            text={snapshot.text}
            delimiter={csvDelimiterOf(item.path) ?? ","}
            pageSize={tablePageSize}
            onPageSize={onTablePageSize}
            t={t}
          />
        );
      }
      if (viewer && activeMode === "tree") return <JsonTree text={snapshot.text} t={t} />;
      return <ArtifactSource text={snapshot.text} filePath={item.path} base={base} label={t("viewArtifacts")} />;
    }
    if (snapshot.kind === "image") {
      return <ImageView key={item.versionId} src={snapshot.dataUri} name={baseNameOf(item.path)} size={item.size} t={t} />;
    }
    if (snapshot.kind === "media") {
      return (
        <MediaPlayer key={item.versionId} src={snapshot.dataUri} mime={snapshot.mime}
          name={baseNameOf(item.path)} size={item.size} t={t} />
      );
    }
    return (
      <PdfView key={item.versionId} src={snapshot.dataUri} name={baseNameOf(item.path)}
        size={item.size} locale={locale} t={t} />
    );
  };

  return (
    <>
      <div className="fm-document-tabs" role="tablist" aria-label={t("openDocuments")}>
        <div className="fm-file-tab" data-active="true">
          <span className="fm-tab" role="tab" aria-selected="true">
            <FileIcon name={baseNameOf(item.path)} isDirectory={false} size={13} />
            <span className="fm-tab-name">{baseNameOf(item.path)}</span>
          </span>
        </div>
      </div>
      <ContentBar>
        <span className="git-badge" style={{ color: gitColor(status.kind) }}
          title={t(status.kind === "added" ? "gitAdded" : "gitModified")}>
          {gitGlyph(status.kind)}
        </span>
        <span className="fm-editor-path" title={item.path}>{displayPath}</span>
        {viewer && viewer.modes.length > 1 && (
          <Segmented<ViewerMode> label={t("viewMode")} value={activeMode}
            options={viewer.modes.map(key => ({ value: key, label: t(key === "source" ? "artifactSource" : MODE_LABEL[key]) }))}
            onChange={setMode} />
        )}
        {showCompare && (
          <Segmented<"current" | "previous"> label={t("artifactCompare")}
            value={compare ? "previous" : "current"}
            options={[
              { value: "current", label: t("artifactCurrent") },
              { value: "previous", label: t("artifactCompare") },
            ]}
            onChange={value => { setCompare(value === "previous"); setNotice(""); }} />
        )}
        <div className="fm-file-tools">
          <span className="fm-editor-fact">{formatSize(item.size)}</span>
          <select className="art-version-select" aria-label={t("artifactHistory")} value={item.versionId}
            onChange={event => { setNotice(""); onSelectVersion(event.target.value); }}>
            {versions.map((entry, index) => (
              <option key={entry.versionId} value={entry.versionId}>
                {t("artifactRound", { count: entry.turnNumber })} · #{versions.length - index}
              </option>
            ))}
          </select>
          <IconButton small label={t("artifactReveal")} disabled={busy} onClick={() => void act("reveal")}>
            <path d="M3 7h6l2 2h10v10H3z" /><path d="M12 17v-5m-2 2 2-2 2 2" />
          </IconButton>
          <IconButton small label={t("artifactSave")} disabled={busy || !!item.unavailable} onClick={() => void act("saveAs")}>
            <path d="M12 4v11m-4-4 4 4 4-4M5 20h14" />
          </IconButton>
        </div>
      </ContentBar>
      {notice && <div className="art-notice" role="status">{notice}</div>}
      <div className="art-preview-stage" aria-busy={snapshot === undefined}>
        {renderPreview()}
      </div>
    </>
  );
}

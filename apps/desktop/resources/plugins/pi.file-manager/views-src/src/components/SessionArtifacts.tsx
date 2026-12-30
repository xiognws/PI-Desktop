import { useCallback, useLayoutEffect, useEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import type { Base } from "../lib/appearance";
import type { Locale, T } from "../i18n";
import { invoke, on } from "../lib/bridge";
import { artifactHistory, fileKey, indexArtifacts, loadArtifactPage, type Artifact, type ArtifactPage } from "../lib/sessionArtifacts";
import { artifactGroups, artifactRows, artifactStatus } from "../lib/artifactTree";
import { IconButton } from "./IconButton";
import { GitIconPath } from "./GitIcons";
import { Segmented, segmentId } from "./Workbench";
import { Skeleton } from "./Skeleton";
import { ArtifactTree } from "./ArtifactTree";
import { ArtifactContent } from "./ArtifactPreview";
import "../styles/artifacts.css";

type SidebarState = { width: number; dragging: boolean; splitter: HTMLAttributes<HTMLDivElement> };

type Props = {
  t: T;
  locale: Locale;
  base: Base;
  remoteReadOnly: boolean;
  currentPath: string | null;
  currentName?: string | null;
  roots: { path: string; name: string }[];
  sidebarOpen: boolean;
  sidebar: SidebarState;
  tablePageSize: number;
  onTablePageSize: (size: number) => void;
  onLink: (url: string) => void;
};

type Selection = { sessionId: string } | null;
type ArtifactLayout = "tree" | "list";

function BoxGlyph() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 7 12 2l9 5v10l-9 5-9-5z" />
      <path d="M3 7l9 5 9-5M12 12v10" />
    </svg>
  );
}

function ArtifactEmptyContent({ t, message }: { t: T; message: string }) {
  return (
    <>
      <div className="fm-document-tabs" role="tablist" aria-label={t("openDocuments")}>
        <span className="fm-tabs-empty">{t("viewArtifacts")}</span>
      </div>
      <div className="fm-views">
        <div className="fm-empty">
          <span className="fm-empty-glyph"><BoxGlyph /></span>
          <h3>{t("viewArtifacts")}</h3>
          <p>{message}</p>
        </div>
      </div>
    </>
  );
}

function ArtifactFrame({ t, sidebarOpen, sidebar, sidebarBody, content }: Props & {
  sidebarBody: ReactNode;
  content: ReactNode;
}) {
  return (
    <>
      <aside
        id="fm-sidebar"
        className="fm-sidebar"
        role="tabpanel"
        hidden={!sidebarOpen}
        style={{ width: sidebar.width }}
        aria-labelledby={segmentId("fm-sidebar", "artifacts")}
      >
        {sidebarOpen ? sidebarBody : null}
      </aside>
      {sidebarOpen ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("sidebarWidth")}
          aria-controls="fm-sidebar"
          className="fm-gutter"
          {...sidebar.splitter}
        />
      ) : null}
      <section className="fm-content" aria-label={t("viewArtifacts")}>{content}</section>
    </>
  );
}

function ArtifactStatusFrame(props: Props & { message: string }) {
  const { t, message } = props;
  const sidebarBody = (
    <>
      <div className="fm-side-head">
        <span className="fm-side-title">{t("viewArtifacts")}</span>
      </div>
      <div className="fm-side-body">
        <p className="fm-side-hint" role="status">{message}</p>
      </div>
    </>
  );
  return (
    <ArtifactFrame {...props} sidebarBody={sidebarBody} content={<ArtifactEmptyContent t={t} message={message} />} />
  );
}

type HistoryProps = Props & { sessionId: string; layout: ArtifactLayout; onLayout: (layout: ArtifactLayout) => void };

function History({ sessionId, layout, onLayout, ...props }: HistoryProps) {
  const { t, locale, base, sidebarOpen, sidebar } = props;
  const [recent, setRecent] = useState(0);
  const [byTurn, setByTurn] = useState(false);
  const [page, setPage] = useState<ArtifactPage>();
  const [selected, setSelected] = useState("");
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(new Set());
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const sequence = useRef(0);

  const load = async (beforeRevision?: number) => {
    const request = ++sequence.current;
    setError(false);
    setLoading(true);
    try {
      const result = await loadArtifactPage(page, beforeRevision, cursor => invoke<ArtifactPage>("session.artifacts.list", {
        expectedSessionId: sessionId,
        limit: 200,
        ...(recent ? { recentTurns: recent } : {}),
        ...(cursor ? { beforeRevision: cursor } : {}),
      }), () => sequence.current === request);
      if (result && sequence.current === request) setPage(result);
    } catch {
      if (sequence.current === request) {
        setError(true);
      }
    } finally {
      if (sequence.current === request) setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    return () => { sequence.current++; };
    // Session identity is the component key; recent and refresh are the reload inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recent, refresh]);

  useEffect(() => {
    let timer: number | undefined;
    const changed = (payload: unknown) => {
      if ((payload as Selection)?.sessionId !== sessionId || timer !== undefined) return;
      timer = window.setTimeout(() => { timer = undefined; setRefresh(value => value + 1); }, 120);
    };
    const off = [on("session:artifactsChanged", changed), on("session:turnEnded", changed), on("session:activated", changed)];
    return () => { off.forEach(stop => stop()); window.clearTimeout(timer); };
  }, [sessionId]);

  const items = page?.items;
  const history = useMemo(() => artifactHistory(items ?? []), [items]);
  const { files, rows, byId, earliest, previous: older } = useMemo(
    () => indexArtifacts(items ?? [], byTurn, history), [items, byTurn, history],
  );
  const item = byId.get(selected) ?? rows[0];
  const versions = item ? files.get(fileKey(item)) ?? [] : [];
  const previous = item ? older.get(item.versionId) : undefined;
  const statusOf = useCallback((entry: Artifact) =>
    artifactStatus(earliest.get(fileKey(entry)) ?? entry.revision, entry), [earliest]);
  // The host may pass a freshly mapped roots array during unrelated workbench updates.
  const rootsKey = JSON.stringify(props.roots);
  const groups = useMemo(() => sidebarOpen ? artifactGroups(rows, byTurn, {
    currentPath: props.currentPath, currentName: props.currentName, roots: JSON.parse(rootsKey),
  }) : [], [sidebarOpen, rows, byTurn, props.currentPath, props.currentName, rootsKey]);
  const model = useMemo(() => artifactRows(groups, layout), [groups, layout]);
  const active = item ? model.files.get(byTurn ? item.versionId : fileKey(item)) : undefined;
  const allExpanded = useMemo(() => model.branches.every(key => !collapsedKeys.has(key)), [model, collapsedKeys]);
  const canToggleAll = model.branches.length > 0;
  const collapseAll = () => setCollapsedKeys(new Set(model.branches));
  const expandAll = () => setCollapsedKeys(new Set());
  const toggleKey = useCallback((key: string) => {
    setCollapsedKeys(previous => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const select = useCallback((entry: Artifact) => setSelected(entry.versionId), []);
  // Pin the implicit first selection too, so a refresh cannot replace its preview.
  useEffect(() => {
    if (item && item.versionId !== selected) setSelected(item.versionId);
  }, [item, selected]);
  useLayoutEffect(() => {
    if (!active) return;
    setCollapsedKeys(old => {
      let next = old;
      for (let parent = active.parent; parent; parent = parent.parent) {
        if (!old.has(parent.key)) continue;
        if (next === old) next = new Set(old);
        next.delete(parent.key);
      }
      return next;
    });
  }, [layout, byTurn, sidebarOpen, item?.versionId]);

  const sidebarBody = (
    <>
      <div className="fm-side-head">
        <span className="fm-side-title">{t("viewArtifacts")}</span>
        <span className="fm-side-actions">
          {layout === "tree" && (
            <IconButton
              small
              className="art-expand-toggle"
              label={t(allExpanded ? "collapseAll" : "expandAll")}
              disabled={!canToggleAll}
              onClick={allExpanded ? collapseAll : expandAll}
            >
              {allExpanded ? (
                <><path d="m7 5 5 5 5-5" /><path d="m7 19 5-5 5 5" /></>
              ) : (
                <><path d="m7 9 5-5 5 5" /><path d="m7 15 5 5 5-5" /></>
              )}
            </IconButton>
          )}
          <span className="art-layout-switch" role="group" aria-label={t("artifactLayout")}>
            <IconButton
              small
              className="art-layout-tree"
              label={t("artifactTreeView")}
              active={layout === "tree"}
              onClick={() => onLayout("tree")}
            >
              <path d="M21 12h-8M21 6H8M21 18h-8M3 6v4c0 1.1.9 2 2 2h3M3 10v6c0 1.1.9 2 2 2h3" />
            </IconButton>
            <IconButton
              small
              className="art-layout-list"
              label={t("artifactListView")}
              active={layout === "list"}
              onClick={() => onLayout("list")}
            >
              <path d="M8 6h12M8 12h12M8 18h12" /><circle cx="4" cy="6" r="1" /><circle cx="4" cy="12" r="1" /><circle cx="4" cy="18" r="1" />
            </IconButton>
          </span>
          <IconButton small className="art-refresh" busy={loading} failed={error} label={t("refresh")} disabled={loading} onClick={() => setRefresh(value => value + 1)}>
            <GitIconPath name="refresh" />
          </IconButton>
        </span>
      </div>
      <div className="fm-side-body fm-side-body-flush">
        <div className="art-controls">
          <Segmented<"file" | "turn">
            className="fm-seg art-mode"
            label={t("viewArtifacts")}
            panelId="fm-artifact-list"
            value={byTurn ? "turn" : "file"}
            options={[
              { value: "file", label: t("artifactByFile") },
              { value: "turn", label: t("artifactByTurn") },
            ]}
            onChange={value => setByTurn(value === "turn")}
          />
          <label className="art-recent">
            {t("artifactRecent")}
            <input
              type="number"
              min={1}
              max={1000}
              placeholder={t("artifactAll")}
              value={recent || ""}
              onChange={event => {
                const raw = event.target.value;
                const count = raw === "" ? 0 : Number(raw);
                if (count !== recent && Number.isInteger(count) && count >= 0 && count <= 1000) {
                  sequence.current++;
                  setPage(undefined);
                  setSelected("");
                  setRecent(count);
                }
              }}
            />
            {t("artifactTurns")}
          </label>
        </div>
        <div
          className="scm-list art-list"
          id="fm-artifact-list"
          role="tabpanel"
          aria-labelledby={segmentId("fm-artifact-list", byTurn ? "turn" : "file")}
        >
          {error && <p className="scm-guide" role="status">{t("artifactError")}</p>}
          {!page ? error ? null : (
            <Skeleton kind="list" label={t("loading")} />
          ) : !rows.length ? (
            <p className="scm-guide" role="status">{t(recent ? "artifactEmptyRecent" : "artifactEmpty")}</p>
          ) : (
            <ArtifactTree key={layout + (byTurn ? ":turn" : ":file")} t={t} layout={layout} rows={model.rows}
              active={active} statusOf={statusOf} collapsed={collapsedKeys} onToggle={toggleKey} onSelect={select} />
          )}
          {page?.nextBeforeRevision && (
            <div className="art-more-wrap">
              <button type="button" className="fm-tbtn" disabled={loading}
                onClick={() => void load(page.nextBeforeRevision ?? undefined)}>
                {t("artifactMore")}
              </button>
            </div>
          )}
        </div>
      </div>
    </>
  );

  const emptyMessage = t(error ? "artifactError" : !page ? "loading" : recent ? "artifactEmptyRecent" : "artifactEmpty");
  const content = item ? (
    <ArtifactContent
      key={`${sessionId}:${item.versionId}`}
      t={t}
      locale={locale}
      base={base}
      sessionId={sessionId}
      item={item}
      previous={previous}
      versions={versions}
      status={statusOf(item)}
      displayPath={item.path}
      tablePageSize={props.tablePageSize}
      onTablePageSize={props.onTablePageSize}
      onSelectVersion={setSelected}
      onLink={props.onLink}
    />
  ) : (
    <ArtifactEmptyContent t={t} message={emptyMessage} />
  );

  return (
    <ArtifactFrame
      {...props}
      t={t}
      sidebarOpen={sidebarOpen}
      sidebar={sidebar}
      sidebarBody={sidebarBody}
      content={content}
    />
  );
}

export function SessionArtifacts(props: Props) {
  const [session, setSession] = useState<Selection>();
  const [unsupported, setUnsupported] = useState(false);
  const [layout, setLayout] = useState<ArtifactLayout>("tree");

  useEffect(() => {
    if (props.remoteReadOnly) return;
    let initial = true;
    const off = on("session:activated", value => {
      initial = false;
      setUnsupported(false);
      setSession(value as Selection);
    });
    invoke<Selection>("session.getActive").then(
      value => { if (initial) setSession(value); },
      () => { if (initial) setUnsupported(true); },
    );
    return () => { initial = false; off(); };
  }, [props.remoteReadOnly]);

  if (props.remoteReadOnly) {
    return <ArtifactStatusFrame {...props} message={props.t("artifactRemote")} />;
  }
  if (!session?.sessionId) {
    return (
      <ArtifactStatusFrame
        {...props}
        message={props.t(unsupported ? "artifactError" : session === undefined ? "loading" : "artifactSelect")}
      />
    );
  }
  return <History key={session.sessionId} sessionId={session.sessionId} layout={layout} onLayout={setLayout} {...props} />;
}

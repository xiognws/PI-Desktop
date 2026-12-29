import { useEffect, useMemo, useRef, useState } from "react";
import { makeT, type Locale } from "../i18n";
import { invoke } from "../lib/bridge";
import type { Failure, RepoContext } from "../lib/rpc";
import { IconButton } from "./IconButton";
import { Skeleton } from './Skeleton';
import { GitIcon, GitIconPath } from "./GitIcons";
import { CommitRail } from "./CommitRail";
import { commitGraph } from "../lib/commitGraph";
import { WindowList } from "./WindowList";
import { copyText } from "../lib/clipboard";

export type HistoryCommit = { oid: string; subject: string; author: string; date: string; graph?: boolean };
type Scope = RepoContext & { locale: Locale };
type HistoryProps = Scope & { onInspect: (commit: HistoryCommit) => void; inspected: HistoryCommit | null; version: number };
type DetailProps = Scope & { oid: string; graph?: boolean };
type GraphCommit = HistoryCommit & { parents: string[]; refs: string[]; head: boolean };
type History = { ok: true; branch: string; commits: GraphCommit[]; nextCursor: { revision: string; offset: number } | null };
type Patch = { kind: "text"; text: string; truncated: boolean } | { kind: "limit" | "binary" | "mode" | "unavailable" };
type Detail = { ok: true; commit: HistoryCommit; parent: string | null; files: { path: string; status: string }[];
  omitted: boolean; selectedPath?: string; patch?: Patch; nextCursor: number | null };

function useHistoryRequest<T extends { ok: true }>(channel: string, payload: object | null, version = 0) {
  const key = JSON.stringify(payload);
  const [tick, setTick] = useState(0);
  const [result, setResult] = useState<{ key: string; version: number; data?: T; error?: Failure }>();
  const current = version + tick;
  useEffect(() => {
    if (key === "null") return;
    let live = true;
    invoke<T | Failure>(channel, JSON.parse(key)).then(r => {
      if (live) setResult(r.ok ? { key, version: current, data: r } : { key, version: current, error: r });
    }).catch(() => { if (live) setResult({ key, version: current, error: { ok: false, code: "BRIDGE", message: "" } }); });
    return () => { live = false; };
  }, [channel, key, current]);
  return { ...(result?.key === key && (result.data || result.version === current) ? result : {}), refresh: () => setTick(n => n + 1) };
}

function usePages<Page extends History | Detail>(channel: string, payload: object, initial: Page, automatic: boolean) {
  const key = JSON.stringify(payload);
  const [pages, setPages] = useState<Page[]>([initial]);
  const [error, setError] = useState<Failure>();
  const [loading, setLoading] = useState(automatic);
  const cursor = pages.at(-1)?.nextCursor;
  useEffect(() => {
    if (!loading || !cursor) return;
    let live = true;
    invoke<Page | Failure>(channel, { ...JSON.parse(key), cursor }).then(result => {
      if (!live) return;
      if (result.ok) setPages(previous => [...previous, result]);
      else setError(result);
      setLoading(automatic && result.ok && !!result.nextCursor);
    }).catch(() => {
      if (!live) return;
      setError({ ok: false, code: "BRIDGE", message: "" });
      setLoading(false);
    });
    return () => { live = false; };
  }, [key, channel, cursor, loading, automatic]);
  return { pages, error, more: !!cursor, loading: !!cursor && loading, load: () => { setError(undefined); setLoading(true); } };
}

export function historyFailure(error: Failure, locale: Locale): string {
  const zh = locale === "zh";
  switch (error.code) {
    case "GIT_REPO_ROOT": case "GIT_LAYOUT": return zh ? "请选择本地普通 Git 仓库的根目录。" : "Select the root of an ordinary local Git repository.";
    case "GIT_BRANCH": return zh ? "请先切换到本地分支。" : "Check out a local branch to view its history.";
    case "GIT_LIMIT": return zh ? "仓库超过预览限制，请直接使用 Git 查看。" : "History exceeds the preview limits. Inspect it in Git.";
    case "GIT_COMMIT": case "GIT_STALE": case "WORKSPACE_CHANGED": return zh ? "项目或分支已变化；请刷新并重新选择提交。" : "The folder or branch changed. Refresh and select a commit again.";
    default: return zh ? "无法读取 Git 历史记录，请刷新或直接使用 Git 查看。" : "Git history could not be read. Refresh or inspect the repository in Git.";
  }
}

function dateLabel(date: string, locale: Locale) {
  const value = new Date(date);
  return Number.isFinite(value.getTime()) ? value.toLocaleString(locale === "zh" ? "zh-CN" : "en") : date;
}

/**
 * History as a sidebar list: one row per commit, newest first, with the short
 * SHA in monospace so a user can match a commit against a terminal log. The
 * row only *selects* a commit; the diff itself opens as a content tab, where
 * there is room for it.
 */
export function GitHistoryList(props: HistoryProps) {
  const { workspacePath, rootPath, projectId, locale, version } = props;
  const t = makeT(locale);
  const [graph, setGraph] = useState(true);
  const payload = { workspacePath, rootPath, projectId, paged: true, graph };
  const request = useHistoryRequest<History>("fm.git.history", payload, version);
  const { data, error, refresh } = request;
  return <>
    <div className="scm-actions scm-graph-controls">
      <GitIcon name="branch" size={14} />
      <select aria-label={t("graphScope")} value={graph ? "all" : "head"} onChange={event => setGraph(event.target.value === "all")}>
        <option value="all">{t("allBranches")}</option>
        <option value="head">{data?.branch || t("currentBranch")}</option>
      </select>
      <IconButton small label={t("refresh")} onClick={refresh}><GitIconPath name="refresh" /></IconButton>
    </div>
    {error ? <p role="alert">{historyFailure(error, locale)}</p> : !data ? <Skeleton kind="list" label={t('loading')} /> : !data.commits.length ? <p>{t("historyEmpty")}</p> :
      <HistoryRows key={`${request.key}:${request.version}`} {...props} initial={data} graph={graph} />}
  </>;
}

function HistoryRows({ workspacePath, rootPath, projectId, graph, initial, locale, onInspect, inspected }: HistoryProps & { initial: History; graph: boolean }) {
  const t = makeT(locale);
  const { pages, error, more, loading, load } = usePages("fm.git.history", { workspacePath, rootPath, projectId, graph, paged: true }, initial, false);
  const sentinel = useRef<HTMLButtonElement>(null);
  const commits = useMemo(() => pages.flatMap(page => page.commits), [pages]);
  const rows = useMemo(() => commitGraph(commits), [commits]);
  const width = useMemo(() => rows.reduce((max, row) => Math.max(max, row.width), 1), [rows]);
  useEffect(() => {
    if (!sentinel.current || loading || error) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) load();
    }, { root: sentinel.current.closest(".scm-list"), rootMargin: "220px" });
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [more, loading, error, pages]);
  return <>
    <WindowList className="scm-commits" items={commits} height={48}>{(commit, index) => {
      const subject = commit.subject || (locale === "zh" ? "（无标题）" : "(no subject)");
      const merge = commit.parents.length > 1 ? t("mergeParents", { count: commit.parents.length }) : "";
      const refs = commit.head ? [initial.branch, ...commit.refs.filter(name => name !== initial.branch)] : commit.refs;
      const title = [subject, refs.join(", "), merge, `${commit.author} · ${dateLabel(commit.date, locale)}`, commit.oid].filter(Boolean).join("\n");
      return <li key={commit.oid}>
        <button type="button" className="scm-commit" data-selected={inspected?.oid === commit.oid}
          title={title} aria-label={title} onClick={() => onInspect({ ...commit, graph })}>
          <CommitRail row={rows[index]} width={width} head={commit.head} />
          <span className="scm-commit-text">
            <span className="scm-commit-subject">{subject}</span>
            <span className="scm-commit-meta">
              {refs.length > 0 && <span className="scm-ref" data-head={commit.head}><GitIcon name="branch" size={11} /><span>{refs[0]}</span>{refs.length > 1 && <b>+{refs.length - 1}</b>}</span>}
              <code>{commit.oid.slice(0, 7)}</code><span>{commit.author}</span><time dateTime={commit.date}>{commit.date.slice(0, 10)}</time>
            </span>
          </span>
        </button>
      </li>;
    }}</WindowList>
    {error && <p role="alert">{historyFailure(error, locale)}</p>}
    {more && <button type="button" className="fm-tbtn scm-more" ref={sentinel} disabled={loading} onClick={load}>{loading ? t("loading") : error ? t("retry") : t("olderCommits")}</button>}
  </>;
}

/**
 * A commit opened as a content tab. Layout answers the question a commit view
 * is opened for: "what changed" — so the file list is a fixed column on the
 * left and the patch takes the rest, rather than stacking a select box above
 * the diff.
 */
export function GitCommitDetail(props: DetailProps) {
  return <Commit key={JSON.stringify([props.workspacePath, props.rootPath, props.projectId, props.oid, props.graph])} {...props} />;
}

function Commit({ locale, ...scope }: DetailProps) {
  const t = makeT(locale);
  const { data, error, refresh } = useHistoryRequest<Detail>("fm.git.commitDetail", { ...scope, paged: true });
  if (error) return <div className="scm-guide"><p role="alert">{historyFailure(error, locale)}</p><button type="button" className="scm-primary" onClick={refresh}>{t("refresh")}</button></div>;
  if (!data) return <Skeleton kind="diff" label={t('loading')} />;
  return <CommitFiles initial={data} locale={locale} {...scope} />;
}

function CommitFiles({ locale, initial, ...scope }: DetailProps & { initial: Detail }) {
  const { oid } = scope;
  const [path, selectPath] = useState<string>();
  const [filter, setFilter] = useState("");
  const [copied, setCopied] = useState(false);
  const zh = locale === "zh";
  const t = makeT(locale);
  const { pages, error, loading, load } = usePages("fm.git.commitDetail", { ...scope, paged: true }, initial, true);
  const { commit, parent } = initial;
  const files = useMemo(() => pages.flatMap(page => page.files), [pages]);
  const visible = useMemo(() => files.filter(file => file.path.toLowerCase().includes(filter.trim().toLowerCase())), [filter, files]);
  const selectedPath = path ?? initial.selectedPath ?? files[0]?.path;
  const selection = useHistoryRequest<Detail>("fm.git.commitDetail", selectedPath && (path || !initial.selectedPath) ? { ...scope, path: selectedPath, patchOnly: true } : null);
  const patch = path || !initial.selectedPath ? selection.data?.patch : initial.patch;
  const copySha = async () => {
    if (await copyText(oid)) { setCopied(true); window.setTimeout(() => setCopied(false), 1200); }
  };
  return <article className="scm-commit-view" aria-label={t("commitDetail")}>
    <header className="scm-commit-head">
      <div className="scm-commit-title">
        <h2>{commit.subject || (zh ? "（无标题）" : "(no subject)")}</h2>
        <span className="scm-commit-meta">
          <span>{commit.author}</span>
          <time dateTime={commit.date}>{dateLabel(commit.date, locale)}</time>
          <code title={oid}>{oid.slice(0, 8)}</code>
          {parent ? <span>{t("compareWithParent", { parent: parent.slice(0, 7) })}</span> : <span>{t("initialCommit")}</span>}
        </span>
      </div>
      <button type="button" className="fm-tbtn scm-copy" onClick={() => void copySha()} title={oid} aria-label={t("copySha")}>
        {copied ? "✓" : <><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="2" /><path d="M3 11H2V2h9v1" /></svg><span>{t("copySha")}</span></>}
      </button>
    </header>
    {pages.some(page => page.omitted) && <p role="status" className="scm-note">{t("diffOmitted")}</p>}
    {error && <p role="alert" className="scm-note">{historyFailure(error, locale)} <button onClick={load}>{t("retry")}</button></p>}
    <div className="scm-commit-body">
      <nav className="scm-commit-files" aria-label={t("commitFilesTitle")}>
        <div className="scm-file-filter">
          <p className="scm-group-caption">{t("commitFilesTitle")}<span className="scm-count">{filter ? `${visible.length} / ` : ""}{files.length}</span></p>
          {(files.length > 20 || loading) && <input type="search" placeholder={t("filterFiles")} aria-label={t("filterFiles")} value={filter} onChange={event => {
            event.currentTarget.closest("nav")!.scrollTop = 0;
            setFilter(event.target.value);
          }} />}
          {loading && <span role="status">{t("loading")}</span>}
        </div>
        {visible.length ? <WindowList items={visible} height={26}>{f => (
          <li key={f.path}>
            <button type="button" data-selected={selectedPath === f.path} title={f.path} onClick={() => selectPath(f.path)}>
              <span className="scm-commit-status" data-status={f.status}>{f.status}</span>
              <span className="scm-name">{f.path.split("/").pop()}</span>
              <small>{f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : ""}</small>
            </button>
          </li>
        )}</WindowList> : !loading && <p className="scm-note">{t(filter ? "filterEmpty" : "noFileChanges")}</p>}
      </nav>
      <div className="scm-commit-patch" key={selectedPath}>
        {selectedPath && <div className="scm-patch-path" title={selectedPath}>{selectedPath}</div>}
        {selection.error ? <p role="alert">{historyFailure(selection.error, locale)} <button onClick={selection.refresh}>{t("retry")}</button></p> :
          !patch && selectedPath ? <Skeleton kind="diff" label={t("loading")} /> : patch?.kind === "text" ? <>
          <PatchText text={patch.text} locale={locale} />
          {patch.truncated && <p className="scm-note">{t("diffPreviewTruncated")}</p>}
        </> : patch ? <p className="scm-note">{({
          binary: t("binaryNoDiff"),
          limit: t("fileOverDiffLimit"),
          mode: t("modeOnlyChange"),
          unavailable: t("noTextDiff"),
        })[patch.kind]}</p> : null}
      </div>
    </div>
  </article>;
}

function PatchText({ text, locale }: { text: string; locale: Locale }) {
  const t = makeT(locale);
  const lines = useMemo(() => text.split("\n"), [text]);
  const [page, setPage] = useState(0);
  const size = 1500;
  const count = Math.ceil(lines.length / size);
  return <>
    {count > 1 && <div className="scm-patch-pages">
      <button type="button" className="fm-tbtn" disabled={!page} aria-label={t("prevPage")} onClick={() => setPage(page - 1)}>‹</button>
      <span role="status">{t("pageOf", { page: page + 1, count })}</span>
      <button type="button" className="fm-tbtn" disabled={page + 1 === count} aria-label={t("nextPage")} onClick={() => setPage(page + 1)}>›</button>
    </div>}
    <pre tabIndex={0} aria-label={locale === "zh" ? "文件差异" : "File diff"}>{lines.slice(page * size, (page + 1) * size).map((line, index) =>
      <span key={index} data-kind={line[0]}>{line}{"\n"}</span>)}</pre>
  </>;
}

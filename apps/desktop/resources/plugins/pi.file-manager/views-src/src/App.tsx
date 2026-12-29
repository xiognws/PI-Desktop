import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bindDirectory, invoke } from "./lib/bridge";
import { readDirectory, applyBadges } from './lib/directoryLoad';
import { applyBase, watchAppearance, type Base, type Locale as HostLocale } from "./lib/appearance";
import { projectGroupKey, sessionKey, watchWorkspace, workspaceKey, type Workspace } from "./lib/workspace";
import { channels, failureMessage, isConflict, type DeleteResponse, type EditorOption, type EditorsResponse, type Failure, type FileEntry, type GitSummary, type HelloResponse, type Prefs, type PrefsResponse, type ReadRequest, type ReadResponse, type RepoContext, type SearchHit, type SearchResponse, type WriteRequest, type WriteResponse } from "./lib/rpc";
import { gitColor, gitGlyph, gitSummaryText, gitTitle } from "./lib/git";
import { useTreeWatch } from "./lib/useTreeWatch";
import { baseNameOf, childPath, formatSize, parentOf } from "./lib/format";
import { absoluteFullPath, absolutePathOf, browsingRoots, findRootForPath, hostActionPath, primaryRootOf, projectKeyOf, rememberProjectRoot, resolveSelectedRoot, samePath, type WorkspaceRoot } from "./lib/roots";

import { makeT, type T } from "./i18n";
import { MODE_LABEL, resolveViewer, type ViewerMode } from "./lib/viewers";
import { toOpenFile, withSavedContent, type OpenFile } from "./lib/openFile";
import { openInBuiltInBrowser, openWithDefaultApp, openWithEditor, revealInFileManager } from "./lib/hostActions";
import { editorsFor } from "./lib/editors";
import { buildFileContextMenuEntries, withBuiltInBrowserEntry } from "./lib/file-context-menu";
import { tabContextMenu, type TabTarget } from './lib/tab-context-menu';
import { movableEntry } from './lib/tree-move';
import { useExplorerMoves } from './lib/useExplorerMoves';
import { copyText } from "./lib/clipboard";
import { isExternalPath, readGitHistoryRequest, watchHostOpenRequests, type HostOpenRequest } from "./lib/hostOpen";
import { openExternalLink } from "./lib/externalLink";
import { isSafeLink } from "./lib/linkSafety";
import { Tree, type DirState } from "./components/Tree";
import { Skeleton } from './components/Skeleton';
import { FileIcon } from "./lib/fileIcons";
import { IconButton } from "./components/IconButton";
import { GitPanel, gitOperationError, type GitSegment } from "./components/GitPanel";
import { ActivityRail, ContentBar, Segmented, StatusBar, createCaretStore, nextTab, segmentId, type SidebarView } from "./components/Workbench";
import { SessionArtifacts } from "./components/SessionArtifacts";
import { GitSync } from "./components/GitSync";
import { GitIcon, GitIconPath } from "./components/GitIcons";
import { GitCommitDetail } from "./components/GitHistory";
import { WindowList } from "./components/WindowList";
import { GitPreview } from "./components/GitPreview";
import { EditorPane } from "./components/EditorPane";
import { ConfirmDialog } from './components/Dialogs';
import { QuickOpen } from './components/QuickOpen';
import { ContextMenu, type MenuEntry } from "./components/ContextMenu";
import type { EditorHandle } from "./lib/editor";
import { useDocumentTabs } from "./lib/documentTabs";
import { contentKind, tabs as paneTabs } from "./lib/pane";
import { scopeFor, useGitWorkspace, type GitScope } from "./lib/gitWorkspace";
import { reviewKey, useReviewTabs, type ReviewTab } from "./lib/reviewTabs";
import { useSidebarSize } from "./lib/sidebarSize";

type SearchState = { hits: SearchHit[]; running: boolean; done: boolean; failed?: boolean };

type Guard = { body: string; paths: string[] } | null;
type Prompt =
  | { kind: "newFile"; parent: string }
  | { kind: "newFolder"; parent: string }
  | { kind: "rename"; entry: FileEntry }
  | null;
type Conflict = { path: string; mtimeMs: number; size: number } | null;
type Menu = ({ x: number; y: number; trigger: HTMLElement } & ({ entry: FileEntry | null } | { tab: TabTarget })) | null;
const withinPath = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

/** `a/b/c.txt` → ["a", "a/b"]：打开文件前要逐级展开并加载的祖先目录。 */
function ancestorPaths(relPath: string): string[] {
  const segments = relPath.split("/");
  const parents: string[] = [];
  for (let index = 1; index < segments.length; index += 1) {
    parents.push(segments.slice(0, index).join("/"));
  }
  return parents;
}

const SEARCH_PAGE = 200;

async function runLimited(paths: string[], visit: (path: string) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, paths.length) }, async () => {
    while (next < paths.length) await visit(paths[next++]);
  }));
}


export default function App() {
  const [hostLocale, setHostLocale] = useState<HostLocale>("en");
  const [base, setBase] = useState<Base>(() =>
    window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark",
  );
  const t: T = useMemo(() => makeT(hostLocale), [hostLocale]);

  const [root, setRoot] = useState<Workspace | null>(null);
  const [sessionSelected, setSessionSelected] = useState(false);
  const [noticePath, setNoticePath] = useState<string | null>(null);
  const lastDirectory = useRef<string | undefined>(undefined);
  const requestSequence = useRef(0);
  const pendingRoots = useRef(new Set<string>());
  const [draftParked, setDraftParked] = useState(false);
  const workspaceRef = useRef<Workspace | null>(null);
  const remoteReadOnly = root?.path.startsWith("remote-project:") === true;
  const [directories, setDirectories] = useState<Map<string, DirState>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const expandToken = useRef(0);
  const [expanding, setExpanding] = useState(false);
  const directoryRequests = useRef(new Map<string, symbol>());
  const pendingLists = useRef(new Map<string, Promise<FileEntry[] | undefined>>());
  const refreshRun = useRef<symbol>();
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [revealRevision, setRevealRevision] = useState(0);
  const documents = useDocumentTabs();
  const [quickOpen, setQuickOpen] = useState(false);
  const tabDrag = useRef<string>();
  const [copyNotice, setCopyNotice] = useState<{ left: number; top: number }>();
  useEffect(() => {
    if (!copyNotice) return;
    const timer = window.setTimeout(() => setCopyNotice(undefined), 1300);
    return () => window.clearTimeout(timer);
  }, [copyNotice]);
  const openFile = documents.active?.file ?? null;
  const dirty = documents.active?.dirty ?? false;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openingPath, setOpeningPath] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<Prefs>({
    splitRatio: 0.32,
    sidebarPosition: "left",
    treeCollapsed: false,
    showIgnored: false,
    watchFiles: true,
    mdPreview: false,
    csvTable: true,
    jsonTree: false,
    tablePageSize: 1000,
    projectRoots: {},
  });
  /** 整个工作区的 git 概览（分支 + 各状态计数），跟着最近一次列表刷新。 */
  const [gitSummary, setGitSummary] = useState<GitSummary | null>(null);
  /**
   * Which view the single sidebar shows. `search` is its own view now: the
   * explorer's inline filter only filters what is already loaded, while the
   * search view walks the whole project.
   */
  const [view, setView] = useState<SidebarView>("files");
  const [gitSegment, setGitSegment] = useState<GitSegment>("changes");
  const [caret] = useState(createCaretStore);
  const [review, dispatchReview] = useReviewTabs();
  const activeReview = review.tabs.find(tab => reviewKey(tab) === review.active);
  const sidebarOpen = !prefs.treeCollapsed;
  /** 这个运行时能不能监听（0.8.0）；不能就把「自动刷新」开关显示成不可用。 */
  const [watchAvailable, setWatchAvailable] = useState(true);
  const [openHtmlInBrowserAvailable, setOpenHtmlInBrowserAvailable] = useState(false);
  /**
   * 打开的文件在外部被改了、而缓冲里还有未保存的改动。
   * 这时**不自动装载**——静默丢掉用户刚敲的字是最糟的一种「自动」；只提示一句，
   * 由用户点「重新加载」（或走原来的未保存确认框）来决定。
   */
  const externalChange = documents.active?.changed ?? false;
  const [ignoreActive, setIgnoreActive] = useState(false);
  const [guard, setGuard] = useState<Guard>(null);
  const [prompt, setPrompt] = useState<Prompt>(null);
  useEffect(() => { if (!sidebarOpen || view !== 'files') setPrompt(null); }, [view, sidebarOpen]);
  const [conflict, setConflict] = useState<Conflict>(null);
  const [menu, setMenu] = useState<Menu>(null);
  const [moving, setMoving] = useState(false);
  const movePending = useRef(false);
  /** 整个项目的搜索词（「搜索」视图）。 */
  const [query, setQuery] = useState("");
  /** 树里那条即时筛选：只过滤已经加载的目录，不发请求。 */
  const [filter, setFilter] = useState("");
  /** 删除前的确认框（删除不可撤销，必须明确确认）。 */
  const [confirmDelete, setConfirmDelete] = useState<{ entry: FileEntry } | null>(null);
  const [search, setSearch] = useState<SearchState>({ hits: [], running: false, done: true });
  /** 头部左上角切换器的菜单锚点（null = 没打开）。 */
  const [rootMenu, setRootMenu] = useState<{ x: number; y: number } | null>(null);
  /**
   * 组信息与偏好（含 root 记忆）都到手了。在那之前宿主请求要先排队 —— 不知道
   * 主根是谁就判断不了「相对路径其实指主根」，也不知道基点该不该切。
   */
  const [ready, setReady] = useState(false);
  /** Local editor candidates are cached by the plugin and refreshed after workspace switches. */
  const [editors, setEditors] = useState<EditorOption[] | null>(null);

  const handleRef = useRef<EditorHandle | null>(null);
  const dirsRef = useRef(directories);
  const revisionRef = useRef(0);
  const openTokenRef = useRef(0);
  const watchReadToken = useRef(0);
  const searchTokenRef = useRef(0);
  // 每次「从磁盘装载」递增，写进 OpenFile.loadToken：编辑器据此区分
  // 「换文件 / 重新加载」与「保存后更新 mtime」。见 lib/openFile.ts。
  const loadTokenRef = useRef(0);
  const saveRef = useRef<(() => Promise<boolean>) | null>(null);
  /** 正在进行的保存（含目标路径）。同一个文件的重复请求复用它，不发出第二次写。 */
  const inFlightRef = useRef<{ path: string; promise: Promise<boolean> } | null>(null);
  /** 保存是异步的：回来时用户可能已经切走，元数据与脏标记不能落到新文件上。 */
  const openPathRef = useRef<string | null>(null);
  const pendingRef = useRef<(() => void) | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const refreshChangesRef = useRef<() => void>(() => {});
  const loadRef = useRef<(path: string, force?: boolean, workspaceRetry?: boolean) => Promise<FileEntry[] | undefined>>(async () => undefined);
  /** Host workspace changed underneath an in-flight panel request: refresh it instead of showing a stale error. */
  const workspaceRefreshRef = useRef<(() => void) | null>(null);
  /** 宿主请求（入口查询串 / view:open 推送）统一走它。 */
  const hostOpenRef = useRef<(request: HostOpenRequest) => void>(() => {});
  /** 宿主请求在 ready 之前到达时先排队，见下面 ready 的 flush effect。 */
  const [pendingOpen, setPendingOpen] = useState<{ request: HostOpenRequest; key: string | null; sequence: number } | null>(null);
  /** 组已经到过，但偏好还没到手：那一份先压着，由 hello 放出去。 */
  const pendingWorkspaceRef = useRef<Workspace | null | undefined>(undefined);
  /** hello 回来过（偏好与 root 记忆都知道了）。 */
  const prefsLoadedRef = useRef(false);
  /**
   * 已经应用过的组身份，用来吃掉首次的重复投递（workspace.get 与 hello 并发）。
   * 初值刻意是 undefined 而不是 null：null 是「没有打开项目」这个合法身份。
   */
  const appliedKeyRef = useRef<string | null | undefined>(undefined);
  const applyRef = useRef<(workspace: Workspace | null) => void>(() => {});
  /** 最新的一份偏好（含 root 记忆）；跨 await 的回调要读到最新值。 */
  const prefsRef = useRef(prefs);
  const rootRef = useRef<Workspace | null>(root);
  /** 当前基点；宿主请求要先拿它比对「要不要切」。 */
  const activeRootRef = useRef<WorkspaceRoot | null>(null);
  /** 头部切换器的按钮节点：菜单关掉后把焦点还给它。 */
  const rootButtonRef = useRef<HTMLButtonElement | null>(null);
  /** 切换器按钮按下时菜单是否已经开着（见 openRootMenu）。 */
  const armedRef = useRef(false);

  // 让回调读到最新值而不必重订阅。
  const dirtyRef = useRef(dirty);
  const tRef = useRef(t);

  dirsRef.current = directories;
  dirtyRef.current = dirty;
  openPathRef.current = openFile ? openFile.path : null;
  tRef.current = t;
  prefsRef.current = prefs;
  rootRef.current = root;

  // 组里全部 folder root（宿主没给 roots 时只有一个，就是主根）。
  const roots = useMemo(() => (root ? browsingRoots(root, t("sessionDirectory")) : []), [root, t]);
  /**
   * 当前浏览的那个 root：记忆里的路径必须命中组里的 roots，否则退回主根。
   * 选择不额外存一份 state —— prefs.projectRoots 是唯一真相（main.js 也按它
   * 推导包含基点），视图只是把它翻译成名字与路径。
   */
  const activeRoot = useMemo(
    () => sessionSelected ? roots.find(entry => entry.session) ?? null :
      root ? resolveSelectedRoot(roots.filter(entry => !entry.session), prefs.projectRoots[projectKeyOf(root)]) : null,
    [prefs.projectRoots, root, roots, sessionSelected],
  );
  /** 头部的名字：看到哪个 folder 就显示哪个。 */
  const headerName = activeRoot?.name ?? root?.name ?? t("title");
  const rootCount = roots.length;
  const switchNotice = activeRoot && noticePath === activeRoot.path
    ? activeRoot.session ? t("sessionSwitched") : t("projectSwitched", { name: activeRoot.name })
    : null;

  useEffect(() => {
    const path = activeRoot?.path;
    if (!path) return;
    const previous = lastDirectory.current;
    lastDirectory.current = path;
    if (!previous || samePath(previous, path)) return;
    setNoticePath(path);
    const timer = window.setTimeout(() => setNoticePath(null), 2200);
    return () => window.clearTimeout(timer);
  }, [activeRoot?.path]);

  // 当前基点写给工具回调（宿主请求要先比对「要不要切」）。
  activeRootRef.current = activeRoot;
  /**
   * 组里多于一个 folder 才有切换器；只有一个 root（或老宿主）时头部就是静态标签。
   * ready 之前偏好与 root 记忆都还没到手：这时候切换等于拿一份空记忆去落盘，
   * 而且随后返回的那份旧偏好会把刚选的基点盖回去（视图与主进程的基点就此分叉）。
   * 所以先只显示静态名字——ready 一到它就是开关。
   */
  const switchable = ready && rootCount > 1 && Boolean(activeRoot);

  const captureTab = useCallback(() => {
    const tab = documents.active;
    if (tab?.file.kind === 'text' && handleRef.current) tab.editor = handleRef.current.capture();
  }, [documents]);

  const persistProjectRoot = useCallback(async (workspace: Workspace, target: WorkspaceRoot) => {
    const key = projectKeyOf(workspace);
    const revision = revisionRef.current;
    const sequence = requestSequence.current;
    pendingRoots.current.add(key);
    const response = await invoke<PrefsResponse>(channels.prefsSet, {
      partial: { projectRoots: { [key]: target.path } }, workspacePath: workspace.path,
    }).catch(() => null);
    if (revision !== revisionRef.current || sequence !== requestSequence.current) return false;
    if (!response?.ok) {
      setError(tRef.current('switchFailed'));
      return false;
    }
    pendingRoots.current.delete(key);
    const projectRoots = rememberProjectRoot(prefsRef.current.projectRoots, key, target.path);
    prefsRef.current = { ...prefsRef.current, projectRoots };
    setPrefs(previous => ({ ...previous, projectRoots }));
    return true;
  }, []);

  useEffect(() => {
    if (!draftParked) return;
    const timer = window.setTimeout(() => setDraftParked(false), 4000);
    return () => window.clearTimeout(timer);
  }, [draftParked]);

  /**
   * 换项目 / 换基点共用的一段：树、展开、选中、搜索、打开的文件全部重来。
   * revision 递增让还在飞的目录列表结果作废（见 loadDirectory 的守卫）。
   */
  const resetExplorer = useCallback(() => {
    revisionRef.current += 1;
    openTokenRef.current += 1;
    openPathRef.current = null;
    setOpeningPath(null);
    setDirectories(new Map());
    setExpanded(new Set());
    setSelected(null);
    documents.clear();
    setQuickOpen(false);
    setCopyNotice(undefined);
    tabDrag.current = undefined;
    setConflict(null);
    pendingRef.current = null;
    setGuard(null);
    setError(null);
    searchTokenRef.current++;
    setQuery("");
    setFilter("");
    setSearch({ hits: [], running: false, done: true });
    setGitSummary(null);
    setIgnoreActive(false);
    setView(current => current === "artifacts" ? current : "files");
    setGitSegment("changes");
    dispatchReview({ type: "clear" });
    expandToken.current++;
    directoryRequests.current.clear();
    pendingLists.current.clear();
    refreshRun.current = undefined;
    setRefreshing(false);
    setRefreshFailed(false);
    setExpanding(false);
    setMenu(null);
    setRootMenu(null);
    setConfirmDelete(null);
    setPrompt(null);
  }, []);

  /**
   * 应用一个项目组（workspace.get / hello 的结果）。同一个组重复投递只应用一次：
   * 轮询与 hello 是两条并发的异步，谁先回来都可能；重复应用会把刚由宿主打开的
   * 文件又清掉。
   */
  const applyWorkspace = useCallback(
    (workspace: Workspace | null) => {
      const key = workspaceKey(workspace);
      if (key === appliedKeyRef.current) return;
      const previous = workspaceRef.current;
      const priorSession = sessionKey(previous);
      const nextSession = sessionKey(workspace);
      const wasSession = activeRootRef.current?.session;
      const sameGroup = workspace && projectGroupKey(previous) === projectGroupKey(workspace);
      const restore = Boolean(nextSession && documents.hasDrafts(nextSession));
      const keepProject = sameGroup && !wasSession && (!restore || documents.tabs.some(tab => tab.dirty));
      appliedKeyRef.current = key;
      workspaceRef.current = workspace;
      setRoot(workspace);
      if (keepProject) return;
      if (priorSession && wasSession) {
        captureTab();
        setDraftParked(documents.park(priorSession));
      } else setDraftParked(false);
      const directory = workspace?.sessionDirectory;
      const session = Boolean(directory && workspace && (restore || samePath(directory.path, workspace.path)));
      const available = workspace ? browsingRoots(workspace, tRef.current('sessionDirectory')) : [];
      const selected = session ? available.find(entry => entry.session) : workspace ?
        resolveSelectedRoot(available.filter(entry => !entry.session), prefsRef.current.projectRoots[projectKeyOf(workspace)]) : null;
      activeRootRef.current = selected ?? null;
      bindDirectory(session ? directory : workspace?.remote ? undefined : selected?.path);
      setSessionSelected(session);
      setNoticePath(null);
      resetExplorer();
      if (restore && nextSession) documents.restore(nextSession);
      if (workspace && selected && !session && pendingRoots.current.has(projectKeyOf(workspace))) {
        void persistProjectRoot(workspace, selected).then(ok => { if (ok) void loadRef.current('', true); });
      } else if (workspace) void loadRef.current("", true);
    },
    [captureTab, documents, persistProjectRoot, resetExplorer],
  );

  applyRef.current = applyWorkspace;

  // ── 外观 ─────────────────────────────────────────────────────────────────

  useEffect(
    () =>
      watchAppearance((_appearance, nextBase, nextLocale) => {
        setBase(nextBase);
        setHostLocale(nextLocale);
      }),
    [],
  );

  // ── 工作区切换 ───────────────────────────────────────────────────────────

  useEffect(() => {
    // 订阅工作区变化：组一变就整体重载（宿主没有给 workpanel 的工作区事件，
    // 只能靠 workspace.get 的轮询；判断键含组 id 与全部 root，见 lib/workspace.ts）。
    // 有未保存内容时先走守卫。
    // 依赖保持为空：watchWorkspace 订阅时会立刻发一次首次结果，若把 t 放进
    // 依赖，切换语言就会重订阅并再次触发「工作区变化」，把树和文件全清掉。
    const stop = watchWorkspace((workspace) => {
      // 偏好（含 root 记忆）还没到手就先压着：基点是由记忆决定的，拿着空记忆
      // 去恢复会加载错目录、还会把用户的选择冲掉。hello 回来后由它放出去。
      if (!prefsLoadedRef.current) {
        pendingWorkspaceRef.current = workspace;
        return;
      }
      // 与 0.4.0 一致：换项目时若有未保存的改动，先问一句（换基点走的是另一个
      // 入口，它自己带守卫，见 switchRoot / applyHostOpen）。
      const apply = () => applyRef.current(workspace);
      if (activeRootRef.current?.session || projectGroupKey(workspaceRef.current) === projectGroupKey(workspace)) {
        apply();
        return;
      }
      const paths = documents.tabs.filter(tab => tab.dirty).map(tab => tab.file.path);
      if (paths.length) {
        pendingRef.current = apply;
        setGuard({ body: tRef.current("dirtyPromptBody", { name: paths.join(", ") }), paths });
        return;
      }
      apply();
    });
    workspaceRefreshRef.current = stop.refresh;
    const stopOpen = watchHostOpenRequests(request => {
      const sequence = ++requestSequence.current;
      stop.beforeOpen(workspace => {
        if (sequence === requestSequence.current) setPendingOpen({ request, key: workspaceKey(workspace), sequence });
      });
    });
    return () => { workspaceRefreshRef.current = null; stopOpen(); stop(); bindDirectory(); };
  }, []);

  // 首次加载：拿偏好、root 记忆与项目组。
  // 这一步必须是「应用项目组」的唯一发令枪之一（另一处是上面的轮询回调）：
  // 两条异步（workspace.get 与 fm.hello）谁先回来都可能，统一在这里收口。
  useEffect(() => {
    void (async () => {
      let workspace: Workspace | null = null;
      try {
        const hello = await invoke<HelloResponse>(channels.hello);
        if (hello?.ok) {
          prefsRef.current = hello.prefs;
          setPrefs(hello.prefs);
          workspace = hello.root;
        }
      } catch {
        /* 偏好拿不到就按默认值继续：不能把视图卡在「没加载」上 */
      }
      prefsLoadedRef.current = true;

      const queued = pendingWorkspaceRef.current;
      pendingWorkspaceRef.current = undefined;
      // 轮询先回来的那份更权威（它就是 workspace.get 的原始结果）；它缺席时
      // 才用 hello 自己带的（组 + 主根 + 选中的 root 记忆）。
      const first = queued === undefined ? workspace : queued;
      applyRef.current(first);
      setReady(true);
    })();
  }, []);

  /** Restore local capabilities after a remote startup; discard probes from an old workspace. */
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const key = workspaceKey(root);
    const current = () => !cancelled && workspaceKey(workspaceRef.current) === key;
    setEditors(null);
    setWatchAvailable(false);
    setOpenHtmlInBrowserAvailable(false);
    if (!root || remoteReadOnly) return;
    void invoke<HelloResponse>(channels.hello).then((response) => {
      if (!current() || !response?.ok) return;
      setWatchAvailable(response.watch?.available === true);
      setOpenHtmlInBrowserAvailable(response.capabilities?.openHtmlInBrowser === true);
    }).catch(() => { /* Optional host capabilities remain unavailable. */ });
    void invoke<EditorsResponse>(channels.editors).then((response) => {
      if (current() && response?.ok) setEditors(response.editors);
    }).catch(() => { /* The default application remains available without detected editors. */ });
    return () => { cancelled = true; };
  }, [ready, root, remoteReadOnly]);

  // ready 之后才放行排队的宿主请求：这个 effect 在应用完项目组的那次渲染之后
  // 才跑，所以 applyHostOpen 读到的组、基点与偏好都是最新的。
  useEffect(() => {
    if (!ready || !pendingOpen) return;
    setPendingOpen(null);
    if (pendingOpen.sequence === requestSequence.current && pendingOpen.key === workspaceKey(root)) {
      hostOpenRef.current(pendingOpen.request);
    }
  }, [ready, root, pendingOpen]);

  // ── 目录操作 ─────────────────────────────────────────────────────────────

  const loadDirectory = useCallback((path: string, force = false, workspaceRetry = false): Promise<FileEntry[] | undefined> => {
    const revision = revisionRef.current;
    const existing = dirsRef.current.get(path);
    // Readers may join an outstanding listing. A mutation/watch refresh must
    // supersede older reads: joining one could hide an event until the next poll.
    if (!force) {
      const pending = pendingLists.current.get(path);
      if (pending) return pending;
      if (existing?.entries && !existing.loading) return Promise.resolve(existing.entries);
    }
    const token = Symbol();
    directoryRequests.current.set(path, token);
    const current = () => revision === revisionRef.current && directoryRequests.current.get(path) === token;
    const setDir = (state: DirState) => setDirectories(prev => {
      const before = prev.get(path);
      if (before && before.entries === state.entries && before.loading === state.loading && before.error === state.error) return prev;
      return new Map(prev).set(path, state);
    });
    if (!existing?.entries) setDir({ loading: true });
    const request = readDirectory(path, workspaceRef.current?.path, existing?.entries, current,
      (entries, loading) => setDir({ entries, loading })).then(result => {
      if (!current() || !result) return;
      if (!result.ok) {
        if (result.code === 'WORKSPACE_CHANGED') {
          workspaceRefreshRef.current?.();
          if (!workspaceRetry) window.setTimeout(() => { if (current()) void loadDirectory(path, true, true); }, 150);
          else setDir({ entries: existing?.entries ?? [] });
        } else setDir({ error: failureMessage(result, t) });
        return;
      }
      if (!path) setIgnoreActive(result.ignoreActive);
      if (!result.pending) setGitSummary(result.git ?? null);
      else void result.pending.then(snapshot => {
        if (!current() || !snapshot?.ok) return;
        setGitSummary(snapshot.git);
        const entries = applyBadges(result.entries, snapshot.badges);
        if (entries !== result.entries) setDir({ entries, loading: false });
      });
      return result.entries;
    }).catch(cause => {
      if (current()) setDir({ error: String((cause as Error).message) });
      return undefined;
    }).finally(() => {
      if (pendingLists.current.get(path) === request) pendingLists.current.delete(path);
    });
    pendingLists.current.set(path, request);
    return request;
  }, [t]);

  // 工作区切换的回调在 effect 里注册一次，通过 ref 拿到最新的加载函数。
  loadRef.current = loadDirectory;

  const toggleDirectory = useCallback(
    (path: string) => {
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return next;
      });
      if (!expanded.has(path)) {
        // Reveal the cached branch immediately, then reconcile visible descendants too.
        const visible = [path, ...[...expanded].filter(dir => dir.startsWith(path + '/') &&
          ancestorPaths(dir).every(parent => parent === path || expanded.has(parent)))];
        const revision = revisionRef.current;
        void runLimited(visible, async dir => {
          if (revision === revisionRef.current) await (pendingLists.current.get(dir) ?? loadDirectory(dir, true));
        });
      }
    },
    [expanded, loadDirectory],
  );

  const refreshTree = useCallback(() => {
    if (refreshRun.current) return;
    const token = refreshRun.current = Symbol();
    setRefreshing(true);
    setRefreshFailed(false);
    const open = ['', ...[...expanded].filter(dir => ancestorPaths(dir).every(parent => expanded.has(parent)))];
    let failed = false;
    void runLimited(open, async path => {
      if (refreshRun.current === token && !await loadDirectory(path, true)) failed = true;
    }).finally(() => {
      if (refreshRun.current !== token) return;
      refreshRun.current = undefined;
      setRefreshFailed(failed);
      setRefreshing(false);
    });
  }, [expanded, loadDirectory]);

  const collapseAll = () => {
    expandToken.current++;
    setExpanding(false);
    setExpanded(new Set());
  };
  const expandAll = async () => {
    const token = ++expandToken.current;
    setExpanding(true);
    const queue = [""];
    const seen = new Set(queue);
    for (let index = 0; index < queue.length && token === expandToken.current;) {
      const batch = queue.slice(index, index + 4);
      index += batch.length;
      const listings = await Promise.all(batch.map(path => loadDirectory(path, true)));
      if (token !== expandToken.current) return;
      const children: string[] = [];
      for (const entries of listings) for (const e of entries ?? []) {
        if (!e.isDirectory || e.isSymlink || (!prefsRef.current.showIgnored && e.ignored) || seen.has(e.path)) continue;
        seen.add(e.path);
        children.push(e.path);
        queue.push(e.path);
      }
      if (children.length) setExpanded(prev => new Set([...prev, ...children]));
    }
    if (token === expandToken.current) setExpanding(false);
  };

  // ── 打开 / 保存 ──────────────────────────────────────────────────────────

  // Review tabs are independent of the editor buffer. Activating one cancels
  // a pending foreground open, but leaves the current file and draft intact.
  const cancelOpening = () => {
    if (!openingPath) return;
    ++openTokenRef.current;
    setOpeningPath(null);
  };
  const activateReview = (key: string) => {
    cancelOpening();
    dispatchReview({ type: "activate", key });
  };
  const openReview = (tab: ReviewTab) => {
    cancelOpening();
    dispatchReview({ type: "open", tab });
  };
  const openDiff = (path: string) => {
    if (!path || isExternalPath(path)) return;
    const existing = review.tabs.find(tab => tab.kind === "diff" && tab.path === path);
    if (existing) activateReview(reviewKey(existing));
    else openReview({ kind: "diff", panel: false, path, scope: "worktree" });
  };
  const focusActiveTab = () => requestAnimationFrame(() => {
    const next = stripRef.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
    (next ?? document.getElementById(segmentId("fm-sidebar", view)))?.focus({ preventScroll: true });
  });
  const closeReview = (key: string) => {
    dispatchReview({ type: "close", keys: new Set([key]) });
    focusActiveTab();
  };

  /**
   * 打开一个路径。只要 path：宿主请求打开的可能是项目之外的绝对路径（会话
   * 临时目录 / 附件），它没有对应的树条目。
   */
  const openEntry = useCallback(
    async (entry: { path: string }, fromWatch = false, reload = false, preview = false, destination?: number) => {
      if (!fromWatch) dispatchReview({ type: "document" });
      const token = fromWatch ? openTokenRef.current : ++openTokenRef.current;
      const readToken = ++watchReadToken.current;
      const current = () => token === openTokenRef.current && (!fromWatch || (readToken === watchReadToken.current && documents.active?.file.path === entry.path));
      // 项目外路径不在树里：选中态置空，免得高亮到一条无关的行。
      const external = isExternalPath(entry.path);
      if (!fromWatch) { setSelected(external ? null : entry.path); setError(null); }
      const cached = documents.get(entry.path);
      if (!fromWatch) setOpeningPath(!cached ? entry.path : null);
      if (!fromWatch && !reload && cached) {
        if (documents.active !== cached) captureTab();
        if (!preview && cached.preview) documents.patch(entry.path, { preview: false });
        documents.activate(entry.path, destination);
        const disk = dirsRef.current.get(parentOf(entry.path))?.entries?.find(e => e.path === entry.path);
        if (disk && disk.mtimeMs > cached.file.mtimeMs + 0.5) documents.patch(entry.path, { changed: true });
        if (!cached.changed || cached.dirty) return;
      }
      try {
        const request: ReadRequest = external
          ? { path: entry.path, external: true }
          : { path: entry.path };
        const response = await invoke<ReadResponse | Failure>(channels.read, { ...request, workspacePath: workspaceRef.current?.path });
        if (!current()) return;
        if ((fromWatch || cached?.changed) && !reload && documents.get(entry.path)?.dirty) { documents.patch(entry.path, { changed: true }); return; }
        if (!response.ok) {
          if (response.code === "WORKSPACE_CHANGED") {
            workspaceRefreshRef.current?.();
            return;
          }
          setError(failureMessage(response, t));
          return;
        }
        loadTokenRef.current += 1;
        if (documents.active?.file.path !== entry.path) captureTab();
        const file = toOpenFile(response, loadTokenRef.current);
        documents.load(file, preview, destination, fromWatch || reload);
        const mode = resolveViewer(file.path, prefsRef.current)?.mode;
        if (mode && !documents.active?.mode) documents.patch(file.path, { mode });
      } catch (cause) {
        if (!current()) return;
        setError(String((cause as Error).message));
      } finally {
        if (!fromWatch && current()) setOpeningPath(null);
      }
    },
    [captureTab, documents, t],
  );


  useTreeWatch(!remoteReadOnly && prefs.watchFiles ? activeRoot?.path ?? null : null, {
    visible: () => ["", ...(sidebarOpen && view === "files" ? [...expanded].filter(dir => ancestorPaths(dir).every(parent => expanded.has(parent))) : [])],
    refresh: dir => loadDirectory(dir, true),
    onPaths: (paths, stale) => {
      documents.noteChanges(paths, stale);
      refreshChangesRef.current();
    },
    document: () => ({ openPath: openPathRef.current, dirty: dirtyRef.current }),
    onDocument: (path, warn) => {
      if (isExternalPath(path)) return;
      documents.patch(path, { changed: true });
      if (!warn) void openEntry({ path }, true);
    },
    onAvailable: setWatchAvailable,
  });

  const withGuard = useCallback(
    (action: () => void, all = false) => {
      const targets = all ? documents.tabs.filter(tab => tab.dirty) : documents.active?.dirty ? [documents.active] : [];
      if (!targets.length) {
        action();
        return;
      }
      pendingRef.current = action;
      const paths = targets.map(tab => tab.file.path);
      setGuard({ body: t("dirtyPromptBody", { name: paths.join(', ') }), paths });
    },
    [documents, t],
  );

  const requestOpen = useCallback(
    (entry: FileEntry) => { void openEntry(entry); },
    [openEntry],
  );

  const closeTabs = (targets: TabTarget[]) => {
    if (!targets.length || saving || movePending.current) return;
    const paths = targets.flatMap(tab => tab.kind === 'file' ? [tab.path] : []);
    const reviews = new Set(targets.flatMap(tab => tab.kind === 'file' ? [] : [reviewKey(tab)]));
    const dirtyPaths = paths.filter(path => documents.get(path)?.dirty);
    const revision = revisionRef.current;
    const close = () => {
      if (revision !== revisionRef.current || movePending.current) return;
      const previous = documents.active;
      ++openTokenRef.current;
      setOpeningPath(null);
      documents.remove(paths, true);
      if (reviews.size) dispatchReview({ type: 'close', keys: reviews });
      if (previous !== documents.active) {
        setError(null);
        const next = documents.active?.file.path;
        setSelected(next && !isExternalPath(next) ? next : null);
        if (next && documents.active?.changed && !documents.active.dirty) void openEntry({ path: next }, true);
        if (!next && !activeReview) {
          const fallback = review.tabs.filter(tab => !reviews.has(reviewKey(tab))).at(-1);
          if (fallback) dispatchReview({ type: "activate", key: reviewKey(fallback) });
        }
      }
      focusActiveTab();
    };
    if (!dirtyPaths.length) { close(); return; }
    pendingRef.current = close;
    setGuard({ body: t('closeDirtyFile', { name: dirtyPaths.join(', ') }), paths: dirtyPaths });
  };
  const closeTab = (path: string) => closeTabs([{ kind: 'file', path }]);

  const persistPrefs = useCallback((partial: Partial<Prefs>) => {
    setPrefs((prev) => ({ ...prev, ...partial }));
    void invoke(channels.prefsSet, { partial }).catch(() => {});
  }, []);

  // ── 项目组：切换正在浏览的 folder root ───────────────────────────────────

  /**
   * 换基点。落盘必须**等它写完**再往下走：包含基点是从 prefs.projectRoots 推导出
   * 来的（main.js 的 selectedRootOf），写没到，下一个通道请求就会按旧基点解析。
   * 落盘失败就什么都不换——宁可让这次切换失败，也不能让树和包含基点各说各话。
   */
  const activateRoot = useCallback(
    async (target: WorkspaceRoot): Promise<boolean> => {
      const workspace = rootRef.current;
      if (!workspace) return false;
      const expected = requestSequence.current;
      const key = projectKeyOf(workspace);
      const project = resolveSelectedRoot(roots.filter(entry => !entry.session), prefsRef.current.projectRoots[key]);
      if (!target.session && (project?.path !== target.path || pendingRoots.current.has(key))) {
        if (!await persistProjectRoot(workspace, target)) return false;
      }
      bindDirectory(target.session ? workspace.sessionDirectory : workspace.remote ? undefined : target.path);
      activeRootRef.current = target;
      setSessionSelected(Boolean(target.session));
      resetExplorer();
      const directory = sessionKey(workspace);
      if (target.session && directory) documents.restore(directory);
      const activated = revisionRef.current;
      await loadRef.current("", true);
      return activated === revisionRef.current && expected === requestSequence.current;
    },
    [documents, persistProjectRoot, resetExplorer, roots],
  );

  /** 切换器里点了一个 folder：照旧先过脏缓冲守卫，取消就什么都不改。 */
  const switchRoot = (target: WorkspaceRoot) => {
    if (!activeRoot || samePath(activeRoot.path, target.path)) return;
    requestSequence.current++;
    withGuard(() => void activateRoot(target), true);
  };

  /** 菜单锚在控件下方；ContextMenu 自己会按视口夹取，靠边也不会跑出去。 */
  const openRootMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (armedRef.current) {
      armedRef.current = false;
      setRootMenu(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    setRootMenu({ x: rect.left, y: rect.bottom + 4 });
  };

  /** 关菜单，并把手柄交回按钮——Escape 之后键盘还能接着用。 */
  const closeRootMenu = () => {
    armedRef.current = false;
    setRootMenu(null);
    rootButtonRef.current?.focus();
  };

  /** 组的文件夹列表：主根标出「主文件夹」，当前在看的那个打勾。 */
  const rootMenuEntries = (): MenuEntry[] =>
    roots.map((entry) => ({
      kind: "item",
      label: entry.name,
      hint: entry.primary ? t(root?.sessionDirectory ? "projectDirectory" : "primaryRoot") : undefined,
      icon: activeRoot && samePath(entry.path, activeRoot.path) ? <CheckGlyph /> : undefined,
      onPick: () => switchRoot(entry),
    }));

  /**
   * 宿主要求打开的文件：两条投递路径（入口查询串 / view:open 推送）最终都落到
   * 这里。三种路径形态各有各的基准（0.5.0）：
   *   项目内相对路径 → 基准是**主根**；当前看的不是主根就先切回主根再打开。
   *   组内绝对路径   → 切到包含它的那个 root，再按「相对那个 root」打开（祖先
   *                    目录照旧展开、行照旧高亮，与点击搜索结果一致）。
   *   组外绝对路径   → 0.4.0 的外部行为：不进树、不高亮、基点不动。
   */
  const applyHostOpen = useCallback(
    (request: HostOpenRequest) => {
      const sequence = ++requestSequence.current;
      const requestedWorkspace = workspaceKey(workspaceRef.current);
      setView("files");
      dispatchReview({ type: "document" });
      const rawPath = request.path;
      const absolute = isExternalPath(rawPath);
      // 组的 root 列表还没到手时（ready 之前）这个请求会被排队，见下面 ready 的 effect。
      const contained = absolute ? findRootForPath(roots, rawPath) : null;
      const base = contained ? contained.root : absolute ? null : primaryRootOf(roots);
      const relPath = contained ? contained.rel : rawPath;

      if (!workspaceRef.current?.sessionDirectory) persistPrefs({ treeCollapsed: true });

      const show = () => {
        if (sequence !== requestSequence.current || workspaceKey(workspaceRef.current) !== requestedWorkspace) return;
        const revision = revisionRef.current;
        // 已经是这个文件：不重装文档，也就不必为脏缓冲再问一遍。
        if (relPath === openPathRef.current) return;
        // 组外的绝对路径不在树里：不展开、也不高亮（openEntry 会把选中态置空）。
        if (!contained && absolute) {
          void openEntry({ path: relPath });
          return;
        }
        // 项目内路径：展开并加载祖先目录，与搜索命中的跳转是同一套做法。
        const parents = ancestorPaths(relPath);
        setSelected(relPath);
        setExpanded((prev) => new Set([...prev, ...parents]));
        void (async () => {
          for (const parent of parents) {
            if (revision !== revisionRef.current) return;
            await loadDirectory(parent);
          }
          if (revision !== revisionRef.current || sequence !== requestSequence.current) return;
          await openEntry({ path: relPath });
        })();
      };

      // 基点没变（也包括「没有项目」与组外路径）：直接开，脏缓冲守卫照旧。
      const pending = !base?.session && workspaceRef.current && pendingRoots.current.has(projectKeyOf(workspaceRef.current));
      if (!base || (!pending && samePath(activeRootRef.current?.path ?? "", base.path))) {
        show();
        return;
      }
      // 要先换基点：换成功再打开；守卫被取消的话基点也不动。
      withGuard(() => {
        if (sequence !== requestSequence.current || workspaceKey(workspaceRef.current) !== requestedWorkspace) return;
        void activateRoot(base).then((ok) => {
          if (ok) show();
        });
      }, true);
    },
    [activateRoot, loadDirectory, openEntry, persistPrefs, roots, withGuard],
  );

  const save = useCallback(
    async (override?: { mtimeMs: number; size: number }, path = documents.active?.file.path): Promise<boolean> => {
      const tab = path ? documents.get(path) : undefined;
      if (movePending.current || !tab || tab.file.kind !== 'text' || tab.file.readOnly) return false;
      // 没有改动就不写盘：Ctrl+S 是习惯动作，不该白抬一次 mtime、白记一行审计，
      // 更不该因为文件在别处被改过而弹出一个「冲突」。带 override 的是冲突框里的
      // 「覆盖」，那是显式意图，照写。
      if (!override && !tab.dirty) return false;
      if (inFlightRef.current) return inFlightRef.current.path === path ? inFlightRef.current.promise : false;
      const target = tab.file, revision = revisionRef.current;
      const tabText = () => (documents.active === tab ? handleRef.current?.text() : undefined) ?? tab.editor?.state.doc.toString() ?? target.text;
      const text = tabText();

      const run = (async (): Promise<boolean> => {
        setSaving(true);
        setError(null);
        try {
          const external = isExternalPath(target.path);
          const request: WriteRequest = {
            path: target.path,
            text,
            expectedMtimeMs: override?.mtimeMs ?? target.mtimeMs,
            expectedSize: override?.size ?? target.size,
            eol: target.eol,
            bom: target.bom,
            // 宿主请求打开的项目外文件：显式声明，主进程只查黑名单，不再要求
            // 路径落在项目根内。
            ...(external ? { external: true } : {}),
          };
          const response = await invoke<WriteResponse>(channels.write, { ...request, workspacePath: workspaceRef.current?.path, expectedRoot: activeRootRef.current?.path });

          // 写是成功了，但用户可能已经切走——那就只认这次写的成功，别把
          // 元数据、脏标记、冲突框落到另一个文件上。
          if (revisionRef.current !== revision || documents.get(target.path) !== tab) return false;

          if (response.ok) {
            // 只更新元数据（下一次乐观锁的期望值）与文本，loadToken 不动：
            // 编辑器里的文档就是刚存下去的那份，不该被重装。
            documents.patch(target.path, { file: withSavedContent(target, response, text), dirty: tabText() !== text, changed: false });
            // 项目外的文件没有对应的树目录要刷新。
            if (!external) void loadDirectory(parentOf(target.path), true);
            if (!external) refreshChangesRef.current();
            return !tab.dirty;
          }
          if (isConflict(response)) {
            setConflict({ path: target.path, mtimeMs: response.mtimeMs, size: response.size });
            return false;
          }
          setError(failureMessage(response, t));
          return false;
        } catch (cause) {
          if (revisionRef.current === revision && documents.get(target.path) === tab) setError(String((cause as Error).message));
          return false;
        } finally {
          setSaving(false);
        }
      })();

      inFlightRef.current = { path: target.path, promise: run };
      try {
        return await run;
      } finally {
        if (inFlightRef.current?.promise === run) inFlightRef.current = null;
      }
    },
    [loadDirectory, documents, t],
  );

  saveRef.current = activeReview || openingPath || view === "artifacts" ? null : save;

  // Ctrl/Cmd+S 在编辑器之外也得能用：点了工具栏按钮、或正停在预览 / 表格 / 树
  // 视图时，焦点不在 CodeMirror 里，编辑器自己的键位收不到这个键。编辑器内部的
  // 绑定保留——它先跑并 preventDefault，这里据此跳过，不会保存两次。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "s" || event.altKey || event.shiftKey) return;
      if (!event.ctrlKey && !event.metaKey) return;
      if (event.defaultPrevented) return;
      event.preventDefault();
      void saveRef.current?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const reloadFromDisk = useCallback(() => {
    if (!openFile) return;
    withGuard(() => void openEntry({ path: openFile.path }, false, true));
  }, [openEntry, openFile, withGuard]);

  // ── 搜索 ─────────────────────────────────────────────────────────────────

  const runSearch = useCallback(async (needle: string) => {
    const token = ++searchTokenRef.current;
    if (!needle.trim()) {
      setSearch({ hits: [], running: false, done: true });
      return;
    }
    setSearch({ hits: [], running: true, done: false });

    let cursor: string | null = null;
    const hits: SearchHit[] = [];
    let published = 0, lastUpdate = 0, retried = false;
    while (token === searchTokenRef.current) {
      let response: SearchResponse | Failure;
      try {
        response = await invoke<SearchResponse | Failure>(channels.search, {
          query: needle,
          cursor,
          limit: SEARCH_PAGE,
        });
      } catch {
        if (token !== searchTokenRef.current) return;
        setSearch(prev => ({ ...prev, running: false, done: true, failed: true }));
        return;
      }
      if (token !== searchTokenRef.current) return;
      // A watcher event can expire an indexed cursor mid-page. Restart once,
      // never append new results to a partial snapshot from another generation.
      if (!response.ok && response.code === 'WORKSPACE_CHANGED' && cursor && !retried) {
        cursor = null; retried = true; hits.length = published = 0;
        setSearch({ hits: [], running: true, done: false });
        continue;
      }
      if (!response.ok || (!response.done && !response.nextCursor)) {
        setSearch(prev => ({ ...prev, running: false, done: true, failed: true }));
        return;
      }
      cursor = response.nextCursor;
      hits.push(...response.matches);
      // First hits are immediate. Subsequent pages publish at most once per
      // frame and in growing batches instead of copying 100k paths 500 times.
      if (response.done || (!published && hits.length) || (performance.now() - lastUpdate >= 16 && hits.length >= published * 1.25)) {
        setSearch({ hits: response.done ? hits : hits.slice(), running: !response.done, done: response.done });
        published = hits.length;
        lastUpdate = performance.now();
      }
      if (response.done) return;
    }
  }, []);

  useEffect(() => {
    if (!query.trim()) {
      searchTokenRef.current += 1;
      setSearch({ hits: [], running: false, done: true });
      return;
    }
    searchTokenRef.current++;
    setSearch({ hits: [], running: true, done: false });
    const timer = window.setTimeout(() => void runSearch(query), query.trim().length < 2 ? 80 : 16);
    return () => { window.clearTimeout(timer); searchTokenRef.current++; };
  }, [query, runSearch]);

  const sidebarPosition = prefs.sidebarPosition === "right" ? "right" : "left";
  const sidebar = useSidebarSize(bodyRef, prefs.sidebarWidth, prefs.splitRatio, width => persistPrefs({ sidebarWidth: width }), sidebarPosition);
  const repoContext = useMemo<RepoContext | null>(() => root && activeRoot && !activeRoot.session && !remoteReadOnly ? {
    workspacePath: root.path, rootPath: activeRoot.path, projectId: root.projectId,
  } : null, [root, activeRoot?.path, remoteReadOnly]);
  const git = useGitWorkspace(repoContext, (sidebarOpen && view === "git") || (activeReview?.kind === "diff" && activeReview.panel), () => refreshTree());
  refreshChangesRef.current = git.refreshChanges;
  const refreshGit = git.refresh;
  const syncInfo = git.info;

  // ── 新建 / 重命名 / 移动 ─────────────────────────────────────────────────

  const beginEdit = (target: NonNullable<Prompt>) => {
    if (remoteReadOnly || moving || saving) return;
    const parent = target.kind === 'rename' ? parentOf(target.entry.path) : target.parent;
    setFilter('');
    if (parent) {
      setExpanded(prev => new Set([...prev, ...ancestorPaths(parent), parent]));
      void loadDirectory(parent);
    }
    setPrompt(target);
  };
  const showArrival = (path: string, revision: number) => {
    setSelected(path);
    requestAnimationFrame(() => {
      if (revision !== revisionRef.current) return;
      const row = document.querySelector<HTMLElement>(`.tree-row[data-path="${CSS.escape(path)}"]`);
      if (row) {
        row.dataset.arrived = 'true';
        if (document.activeElement === document.body) row.focus({ preventScroll: true });
        window.setTimeout(() => delete row.dataset.arrived, 1000);
      }
    });
  };
  const onPromptSubmit = async (value: string) => {
    const active = prompt;
    const revision = revisionRef.current;
    setPrompt(null);
    value = value.trim();
    if (!active || !value || remoteReadOnly || movePending.current || inFlightRef.current) return;
    if (active.kind === 'rename' && value === active.entry.name) return;
    setError(null);
    movePending.current = true;
    setMoving(true);
    try {
      if (active.kind === "newFile" || active.kind === "newFolder") {
        const response = await invoke<{ ok: true } | Failure>(channels.create, {
          parent: active.parent,
          name: value,
          isDirectory: active.kind === "newFolder",
        });
        if (revision !== revisionRef.current) return;
        if (!response.ok) {
          setError(failureMessage(response, t));
          return;
        }
        refreshChangesRef.current();
        await loadDirectory(active.parent, true);
        if (revision !== revisionRef.current) return;
        showArrival(childPath(active.parent, value), revision);
        if (active.parent) setExpanded((prev) => new Set(prev).add(active.parent));
      } else if (active.kind === "rename") {
        if (documents.tabs.some(tab => withinPath(tab.file.path, childPath(parentOf(active.entry.path), value)))) {
          setError(t('moveConflict'));
          return;
        }
        const response = await invoke<{ ok: true; entry: FileEntry } | Failure>(channels.rename, {
          path: active.entry.path,
          newName: value,
        });
        if (revision !== revisionRef.current) return;
        if (!response.ok) {
          setError(failureMessage(response, t));
          return;
        }
        documents.move(active.entry.path, response.entry.path);
        if (active.entry.isDirectory) {
          const within = (path: string) => withinPath(path, active.entry.path);
          const reopen = [...expanded].filter(within).map(p => response.entry.path + p.slice(active.entry.path.length));
          setExpanded(prev => new Set([...prev].filter(p => !within(p)).concat(reopen)));
          setDirectories(prev => new Map([...prev].filter(([path]) => !within(path))));
          for (const path of directoryRequests.current.keys()) if (within(path)) directoryRequests.current.delete(path);
          for (const path of pendingLists.current.keys()) if (within(path)) pendingLists.current.delete(path);
          void runLimited(reopen, async path => { if (revision === revisionRef.current) await loadDirectory(path, true); });
        }
        refreshChangesRef.current();
        await loadDirectory(parentOf(active.entry.path), true);
        if (revision !== revisionRef.current) return;
        showArrival(response.entry.path, revision);
      }
      if (query.trim()) void runSearch(query);
    } catch (cause) {
      if (revision === revisionRef.current) setError(String((cause as Error).message));
    } finally {
      movePending.current = false;
      setMoving(false);
    }
  };
  const runDelete = useCallback(
    async (entry: FileEntry) => {
      const revision = revisionRef.current;
      if (documents.tabs.some(tab => tab.dirty && withinPath(tab.file.path, entry.path))) {
        setError(t('deleteDraft'));
        return;
      }
      const external = isExternalPath(entry.path);
      try {
        const response = await invoke<DeleteResponse | Failure>(channels.delete, {
          path: entry.path,
          // 项目外路径要显式声明：主进程只查黑名单，不再要求落在项目根内。
          ...(external ? { external: true } : {}),
        });
        if (revision !== revisionRef.current) return;
        if (!response.ok) {
          setError(failureMessage(response, t));
          return;
        }
        // 项目外路径没有树目录可刷新，也不参与选中态。
        const siblings = dirsRef.current.get(parentOf(entry.path))?.entries ?? [];
        const index = siblings.findIndex(e => e.path === entry.path);
        const remaining = external ? [] : await loadDirectory(parentOf(entry.path), true);
        if (revision !== revisionRef.current) return;
        const available = (e: FileEntry) => !e.isSymlink && (prefsRef.current.showIgnored || !e.ignored);
        const neighbor = remaining?.slice(Math.max(index, 0)).find(available) ?? remaining?.slice(0, index).reverse().find(available);
        setSelected(prev => prev && withinPath(prev, entry.path) ? neighbor?.path ?? (parentOf(entry.path) || null) : prev);
        if (entry.isDirectory) {
          setExpanded(prev => new Set([...prev].filter(p => !withinPath(p, entry.path))));
          setDirectories(prev => new Map([...prev].filter(([p]) => !withinPath(p, entry.path))));
          for (const path of directoryRequests.current.keys()) if (withinPath(path, entry.path)) directoryRequests.current.delete(path);
        }
        if (query.trim()) void runSearch(query);
        // 删的正是当前打开的文件：编辑器里那份内容已经没有对应的磁盘文件了。
        documents.remove(documents.tabs.filter(tab => !tab.dirty && withinPath(tab.file.path, entry.path)).map(tab => tab.file.path));
        if (!external) refreshChangesRef.current();
      } catch (cause) {
        setError(String((cause as Error).message));
      }
    },
    [documents, loadDirectory, t, query, runSearch],
  );

  const moveEntry = async (entry: FileEntry, toDir: string) => {
    if (remoteReadOnly || inFlightRef.current || movePending.current) return false;
    const destination = childPath(toDir, entry.name);
    if (documents.tabs.some(tab => withinPath(tab.file.path, destination))) {
      setError(t('moveConflict'));
      return false;
    }
    const revision = revisionRef.current;
    movePending.current = true;
    setMoving(true);
    setError(null);
    ++openTokenRef.current;
    setOpeningPath(null);
    try {
      const result = await invoke<{ ok: true; entry: FileEntry | null } | Failure>(channels.move, {
        from: entry.path, toDir, workspacePath: workspaceRef.current?.path, expectedRoot: activeRoot?.path,
        expectedSource: entry.isDirectory ? { isDirectory: true, directoryId: entry.directoryId }
          : { isDirectory: false, mtimeMs: entry.mtimeMs, size: entry.size },
      });
      if (revision !== revisionRef.current) return false;
      if (!result.ok) { setError(failureMessage(result, t)); return false; }
      if (!result.entry) return false;
      const dest = result.entry.path;
      const within = (path: string) => withinPath(path, entry.path);
      ++openTokenRef.current;
      setOpeningPath(null);
      documents.move(entry.path, dest);
      refreshChangesRef.current();
      setFilter('');
      setSelected(dest);
      expandToken.current++;
      setExpanding(false);
      setExpanded(prev => new Set([...prev].filter(path => !within(path)).concat(ancestorPaths(dest))));
      setDirectories(prev => new Map([...prev].filter(([path]) => !within(path))));
      for (const path of directoryRequests.current.keys()) if (within(path)) directoryRequests.current.delete(path);
      for (const path of pendingLists.current.keys()) if (within(path)) pendingLists.current.delete(path);
      if (query.trim()) void runSearch(query);
      await Promise.all([loadDirectory(parentOf(entry.path), true), loadDirectory(toDir, true)]);
      if (revision === revisionRef.current) showArrival(dest, revision);
      return true;
    } catch (cause) {
      if (revision === revisionRef.current) setError(String((cause as Error).message));
      return false;
    } finally {
      movePending.current = false;
      setMoving(false);
    }
  };
  const moves = useExplorerMoves(directories, revisionRef.current, !remoteReadOnly && !saving && !moving, moveEntry);

  const openMenu = (event: React.MouseEvent<HTMLElement>, entry: FileEntry | null) => {
    if (entry) setSelected(entry.path);
    setMenu({ x: event.clientX, y: event.clientY, entry, trigger: event.currentTarget });
  };
  const openTabMenu = (event: React.MouseEvent<HTMLElement>, tab: TabTarget) => {
    event.preventDefault();
    const trigger = event.currentTarget.querySelector<HTMLElement>('[role=tab]') ?? event.currentTarget;
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({ x: rect.left, y: rect.bottom + 3, tab, trigger });
  };

  /**
   * 链接：危险协议照旧只提示；http(s)/mailto 交给系统浏览器（issue #2）。
   * 视图自己绝不导航——一旦离开插件页面就回不来。宿主拒绝、权限未授予或旧宿主
   * 没有这条通道时，降级成把地址告诉用户的 toast。
   */
  const onLink = useCallback((url: string) => {
    const hint = () => {
      void invoke("ui.showToast", { message: tRef.current("linkHint", { url }) }).catch(() => {});
    };
    if (!isSafeLink(url)) {
      hint();
      return;
    }
    void openExternalLink(url).catch(hint);
  }, []);

  /**
   * 默认应用、内置 Browser 与文件夹显示由宿主执行，受 manifest.fs.read 范围约束。
   * 失败走 toast 而不是插件的错误横幅——这些动作与当前打开的文件无关。
   */
  const runHostAction = useCallback((action: "open" | "browser" | "reveal", path: string) => {
    const run = action === "open"
      ? openWithDefaultApp
      : action === "browser"
        ? openInBuiltInBrowser
        : revealInFileManager;
    void run(path).catch(() => {
      void invoke("ui.showToast", {
        message: tRef.current(
          action === "open" ? "openError" : action === "browser" ? "openInBuiltInBrowserError" : "revealError",
        ),
      }).catch(() => {});
    });
  }, []);

  /**
   * 复制一段路径到剪贴板。成功与失败都给 toast：这是「点了应该有反应」的动作，
   * 静默失败会让人以为系统剪贴板坏了。文案里带上复制的内容，方便自证。
   */
  const copyPath = useCallback(async (value: string, sha = false) => {
    const rect = document.activeElement?.getBoundingClientRect();
    const revision = revisionRef.current;
    const ok = await copyText(value);
    if (ok && !sha && revision === revisionRef.current) {
      setCopyNotice({ left: Math.max(6, Math.min(window.innerWidth - 112, rect?.left ?? 8)),
        top: Math.max(6, Math.min(window.innerHeight - 38, (rect?.bottom ?? 8) + 3)) });
      return;
    }
    void invoke("ui.showToast", {
      message: ok
        ? sha ? tRef.current('shaCopied') : tRef.current("pathCopied", { path: value })
        : tRef.current("copyFailed"),
    }).catch(() => {});
  }, []);

  /**
   * 「通过…打开」：路径与编辑器 id 一起交给插件主进程，它按同一套根内包含与凭据
   * 黑名单解析路径，并且只认自己探测出来的编辑器 id。
   */
  const runOpenWith = useCallback((path: string, id: string) => {
    void openWithEditor(path, id).catch(() => {
      void invoke("ui.showToast", { message: tRef.current("openWithFailed") }).catch(() => {});
    });
  }, []);

  /**
   * 「通过…打开」二级菜单的内容。
   *
   * HTML、HTM、XHTML 且宿主支持时，内置 Browser 项排在最前并与外部程序分隔；
   * 后面固定是系统默认应用（走宿主的 fs.openDefault）和主进程探测到的程序，按
   * 条目过滤（lib/editors.ts）：编辑器什么都能打开，外部浏览器只对网页文件出现。
   * 拿 Chrome 打开 App.tsx 只会看到一个纯文本加载页，那是把噪音摆进菜单。
   *
   * 过滤后一个都不剩（例如 .ts 文件上只装了浏览器）时只留默认应用那一项，不摆点了
   * 没反应的条目。目录允许交给编辑器（编辑器自己决定是打开目录还是文件），但
   * 内置 Browser 与「系统默认应用」都只接受文件。
   */
  const openWithEntries = (target: FileEntry | null): MenuEntry[] => {
    if (!target) {
      return [{ kind: "item", label: t("openWithEmpty"), disabled: true, onPick: () => {} }];
    }
    const absolute = absoluteFullPath(target.path, activeRootRef.current);
    const items: MenuEntry[] = target.isDirectory ? [] : [
      {
        kind: "item",
        label: t("openWithDefault"),
        onPick: () => runHostAction("open", hostActionPath(target.path, activeRootRef.current)),
      },
    ];
    const applicable = editorsFor(editors, target);
    for (const editor of applicable) {
      items.push({
        kind: "item",
        label: editor.label,
        onPick: () => runOpenWith(absolute, editor.id),
      });
    }
    // 探到一个程序都没有 vs 探到了但对这个文件不适用：前者值得说一句「没找到」，
    // 后者只是这个文件没有额外选项，默认应用已经够用，不再多摆一行。
    if ((editors ?? []).length === 0) {
      items.push({ kind: "item", label: t("openWithEmpty"), disabled: true, onPick: () => {} });
    }
    return withBuiltInBrowserEntry(
      target,
      openHtmlInBrowserAvailable,
      t("openInBuiltInBrowser"),
      items,
      (entry) => runHostAction("browser", hostActionPath(entry.path, activeRootRef.current)),
    );
  };

  // 结构化视图（Markdown 预览 / 表格 / 树）只对文本文件成立；具体有哪几种、
  // 默认落在哪一侧，全部由 lib/viewers.ts 一处判定，偏好决定默认值。
  const viewer = openFile && openFile.kind === "text" ? resolveViewer(openFile.path, prefs) : null;
  if (viewer && documents.active?.mode && viewer.modes.includes(documents.active.mode)) viewer.mode = documents.active.mode;
  /**
   * 当前打开文件的 git 状态。fm.read 打开那一刻就带回来了（左侧列表收起时也只有
   * 这一条路）；打开之后才发生的改动——用户自己刚存过一次——由树里的徽标补上，
   * 否则「保存之后右侧的『变更』按钮凭空消失」。
   */
  const listedOpenFile = openFile && moves.lookup(openFile.path);
  const openFileGit = listedOpenFile ? listedOpenFile.git : openFile?.git ?? null;

  const changeViewerMode = (mode: ViewerMode) => {
    if (!viewer) return;
    if (openFile) documents.patch(openFile.path, { mode });
    if (viewer.modes.includes("markdown")) persistPrefs({ mdPreview: mode === "markdown" });
    else if (viewer.modes.includes("table")) persistPrefs({ csvTable: mode === "table" });
    else if (viewer.modes.includes("tree")) persistPrefs({ jsonTree: mode === "tree" });
  };

  const menuEntries = (current: NonNullable<Menu>): MenuEntry[] => {
    const absolute = (path: string) => absoluteFullPath(path, fileRoot);
    if ('tab' in current) return tabContextMenu({
      target: current.tab, t, busy: saving || moving, absolute,
      tabs: [...documentTabs.map(({ file }) => ({ kind: 'file' as const, path: file.path })), ...review.tabs],
      dirty: new Set(documentTabs.filter(tab => tab.dirty).map(tab => tab.file.path)),
      close: closeTabs, save: path => void save(undefined, path), copy: value => void copyPath(value, current.tab.kind === 'commit'),
      reveal: path => revealPath(path, false),
    });
    const target = current.entry;
    return buildFileContextMenuEntries({
      readOnly: remoteReadOnly,
      writable: moves.enabled && (!target || movableEntry(target)),
      canPaste: moves.canPaste(target),
      target,
      labels: {
        open: t('open'),
        toggleFolder: t(target && expanded.has(target.path) ? 'collapseFolder' : 'expandFolder'),
        cut: t(target && moves.pending?.path === target.path ? 'cancelCut' : 'cut'),
        pasteHere: t('pasteHere'),
        newFile: t("newFile"),
        newFolder: t("newFolder"),
        rename: t("rename"),
        delete: t("delete"),
        copyPath: t("copyPath"),
        copyRelativePath: t("copyRelativePath"),
        copyAbsolutePath: t("copyAbsolutePath"),
        openWithSubmenu: t("openWithSubmenu"),
        viewChanges: t("viewChanges"),
        revealInFolder: t("revealInFolder"),
        refresh: t(target ? 'refreshFolder' : 'refresh'),
      },
      openWithEntries: target && !remoteReadOnly ? openWithEntries(target) : [],
      onOpen: entry => entry.isDirectory ? toggleDirectory(entry.path) : requestOpen(entry),
      onCut: entry => {
        moves.toggleCut(entry);
        current.trigger.focus({ preventScroll: true });
      },
      onPaste: () => void moves.paste(target),
      onNewFile: parent => beginEdit({ kind: 'newFile', parent }),
      onNewFolder: parent => beginEdit({ kind: 'newFolder', parent }),
      onRename: entry => beginEdit({ kind: 'rename', entry }),
      onDelete: (entry) => {
        if (documents.tabs.some(tab => tab.dirty && withinPath(tab.file.path, entry.path))) {
          setError(t('deleteDraft'));
          return;
        }
        setSelected(entry.path);
        setConfirmDelete({ entry });
      },
      onCopyRelativePath: (entry) => void copyPath(entry.path),
      onCopyAbsolutePath: (entry) => void copyPath(absolute(entry.path)),
      onViewChanges: (entry) => { setMenu(null); openDiff(entry.path); },
      onRevealInFolder: (entry) =>
        runHostAction("reveal", hostActionPath(entry.path, activeRootRef.current)),
      onRefresh: (directory) => {
        if (directory) setExpanded(prev => new Set(prev).add(directory));
        void loadDirectory(directory, true);
      },
    });
  };

  // ── 视图切换 ─────────────────────────────────────────────────────────────

  const showView = useCallback((next: SidebarView, toggle = false) => {
    const collapsed = prefsRef.current.treeCollapsed;
    if (toggle && !collapsed && view === next) {
      persistPrefs({ treeCollapsed: true });
      return;
    }
    if (collapsed) persistPrefs({ treeCollapsed: false });
    if (next === 'artifacts' && view !== next) captureTab();
    if (next === "git" && (collapsed || view !== "git")) refreshGit();
    setView(next);
  }, [captureTab, persistPrefs, refreshGit, view]);

  hostOpenRef.current = (request: HostOpenRequest) => {
    const history = readGitHistoryRequest(request.path);
    if (!history) {
      applyHostOpen(request);
      return;
    }
    const sequence = ++requestSequence.current;
    const reveal = () => {
      if (sequence !== requestSequence.current) return;
      showView("git");
      setGitSegment("history");
      if (history.commit) openReview({ kind: "commit", commit: { oid: history.commit, subject: "", author: "", date: "" } });
    };
    if (!root || (!activeRoot?.session && !pendingRoots.current.has(projectKeyOf(root)))) return reveal();
    const project = resolveSelectedRoot(roots.filter(entry => !entry.session), prefsRef.current.projectRoots[projectKeyOf(root)]);
    if (project) withGuard(() => {
      if (sequence === requestSequence.current) void activateRoot(project).then(ok => { if (ok) reveal(); });
    }, true);
  };

  const onWorkbenchKey = (event: React.KeyboardEvent) => {
    if (event.defaultPrevented || event.repeat || event.nativeEvent.isComposing || menu || guard || prompt || conflict || confirmDelete || quickOpen || rootMenu) return;
    if (event.altKey) {
      if (!event.ctrlKey && !event.metaKey && !event.shiftKey && ['ArrowLeft', 'ArrowRight'].includes(event.key)
          && !(event.target instanceof Element && event.target.closest('input,textarea,[contenteditable=true]'))) {
        const to = documents.neighbor(event.key === 'ArrowLeft' ? -1 : 1);
        if (to) { event.preventDefault(); if (view === 'artifacts') showView('files'); void openEntry(to, false, false, false, to.index); }
      }
      return;
    }
    if (event.key === 'Escape' && moves.pending) { moves.cancelCut(); return; }
    if (!(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (!event.shiftKey && key === 'p' && !remoteReadOnly && activeRoot) {
      event.preventDefault(); setQuickOpen(true); return;
    }
    if (event.shiftKey && key === 't' && documents.lastClosed) {
      event.preventDefault(); if (view === 'artifacts') showView('files');
      void openEntry({ path: documents.lastClosed }); return;
    }
    if (key === 'tab' && documents.tabs.length) {
      const paths = documents.recent.filter(path => documents.get(path) && path !== openFile?.path);
      const path = event.shiftKey ? paths.at(-1) : paths[0];
      if (path) {
        event.preventDefault(); if (view === 'artifacts') showView('files');
        void openEntry({ path }); focusActiveTab();
      }
      return;
    }
    if (event.shiftKey && (key === "e" || key === "f" || key === "g")) {
      event.preventDefault();
      const next = key === "e" ? "files" : key === "f" ? "search" : "git";
      showView(next);
      requestAnimationFrame(() => {
        if (next === "search") searchInput.current?.focus();
        else document.getElementById(segmentId("fm-sidebar", next))?.focus();
      });
    } else if (!event.shiftKey && key === "b") {
      event.preventDefault();
      persistPrefs({ treeCollapsed: sidebarOpen });
      if (sidebarOpen && (event.target instanceof Element) && event.target.closest("#fm-sidebar, .fm-gutter")) {
        document.getElementById(segmentId("fm-sidebar", view))?.focus();
      }
    } else if (!event.shiftKey && key === "w" && (view === "artifacts" || activeReview || openFile)) {
      event.preventDefault();
      if (view === "artifacts") setView("files");
      else if (activeReview) closeReview(reviewKey(activeReview));
      else if (openFile) closeTab(openFile.path);
    }
  };

  // ── 渲染 ─────────────────────────────────────────────────────────────────
  const searchActive = query.trim().length > 0;
  const documentTabs = documents.tabs;
  const fileTabId = (path: string) => segmentId("fm-content-panel", `file-${encodeURIComponent(path)}`);
  const reviewTabId = (key: string) => segmentId("fm-content-panel", encodeURIComponent(key));
  const activeTabId = activeReview ? reviewTabId(reviewKey(activeReview)) : openFile ? fileTabId(openFile.path) : undefined;
  useEffect(() => {
    stripRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTabId]);
  const nameCounts = new Map<string, number>();
  for (const { file } of documentTabs) {
    const name = baseNameOf(file.path);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const activeDiff = activeReview?.kind === "diff" ? activeReview : null;
  const activeCommit = activeReview?.kind === "commit" ? activeReview.commit : null;
  const diffEntry = activeDiff?.panel ? git.snapshot?.entries.find(entry => entry.path === activeDiff.path) : undefined;
  const diffScope = activeDiff ? scopeFor(diffEntry, activeDiff.scope) : "worktree";
  const diffFailure = git.changesError ?? (!git.changesSupported && git.infoReady ? git.infoError : null);
  const diffUnavailable = activeDiff?.panel && (diffFailure || (git.infoReady && !git.changesSupported))
    ? (diffFailure ? gitOperationError(diffFailure, t) : t("gitUnavailable")) : undefined;
  const documentVisible = !activeReview && !openingPath;
  const sourceVisible = documentVisible && openFile?.kind === "text" && (!viewer || viewer.mode === "source");
  const wrapLines = prefs.wrapLines !== false;
  const relatedDiff = activeDiff?.path === openFile?.path && !!activeDiff;
  const options = openFile && (documentVisible || relatedDiff) && openFile.kind === "text" ?
    paneTabs({ modes: viewer?.modes ?? null, hasGit: !!openFileGit || relatedDiff, isText: true }) : [];
  const viewMode = relatedDiff ? "diff" : viewer?.mode ?? "source";
  const fileRoot = root?.remote && activeRoot ? { ...activeRoot, path: root.remote.path } : activeRoot;
  const displayFilePath = openFile ? (isExternalPath(openFile.path) ? openFile.path : absolutePathOf(openFile.path, fileRoot)) : "";
  const documentKind = contentKind({ fileKind: openFile?.kind ?? null, viewerMode: viewer?.mode ?? "source", diffOpen: false });
  const kind = activeCommit ? t("commitDetail") : activeDiff ? t("changes") : openingPath ? t("loading") : openFile ? t({
    editor: "statusSource", markdown: "previewMode", table: "tableMode", tree: "treeMode", image: "statusImage", media: "statusMedia",
    pdf: "pdfTitle", sqlite: "sqliteTitle", binary: "statusBinary", tooLarge: "statusBinary", diff: "changes",
  }[documentKind] as Parameters<T>[0]) : null;
  const syncOutcome = git.outcome?.operation === "sync" ? git.outcome : null;
  const hiddenGitError = (view !== "git" || !sidebarOpen) ? git.outcome?.error : null;
  const globalError = error ?? ((syncOutcome?.error ?? hiddenGitError) ? gitOperationError((syncOutcome?.error ?? hiddenGitError)!, t) : null);

  /**
   * 新建文件 / 文件夹落在哪：有选中目录就是它，选中的是文件就落在它所在的目录，
   * 什么都没选就落在根。与右键菜单里的做法一致，只是头部按钮需要一个默认值。
   */
  const selectedDirectory = useMemo(() => {
    if (!selected) return "";
    const entry = directories.get(parentOf(selected))?.entries?.find(e => e.path === selected);
    if (entry?.isDirectory) return selected;
    return parentOf(selected);
  }, [directories, selected]);

  /**
   * 点搜索结果：逐级展开并加载祖先目录，然后打开它。与树里点同一个文件后
   * 的视觉结果一致（展开、高亮、内容区装载），只是入口不同。
   */
  const revealPath = (path: string, directory: boolean) => {
    const revision = revisionRef.current;
    showView('files');
    setFilter("");
    const parents = [...ancestorPaths(path), ...(directory ? [path] : [])];
    setExpanded(prev => new Set([...prev, ...parents]));
    setSelected(path);
    setRevealRevision(n => n + 1);
    void (async () => {
      for (const parent of parents) {
        if (revision !== revisionRef.current) return;
        await loadDirectory(parent);
      }
    })();
  };
  const openHit = (hit: SearchHit) => {
    revealPath(hit.path, hit.isDirectory);
    if (!hit.isDirectory) void openEntry({ path: hit.path });
  };

  return (
    <div className="fm-app" onKeyDown={onWorkbenchKey}>
      {copyNotice && <span className="fm-copy-notice" style={copyNotice} role="status">{hostLocale === 'zh' ? '已复制' : 'Copied'}</span>}
      {quickOpen && <QuickOpen recent={documents.recent} locale={hostLocale} onClose={() => setQuickOpen(false)}
        onOpen={path => { setQuickOpen(false); if (!isExternalPath(path)) revealPath(path, false); else if (view === 'artifacts') showView('files'); void openEntry({ path }); }} />}
      <header className="fm-topbar">
        <span className="fm-brand">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 6h6l2 2h10v12H3z" />
          </svg>
          {t("title")}
        </span>

        {switchable ? (
          /* 组的文件夹多于一个：这个名字本身就是切换器。菜单复用 ContextMenu
             （Escape 与点到外面都会关、↑↓ / Home / End 可用），按钮自己提供
             aria-haspopup / aria-expanded 与可读名字。 */
          <button
            ref={rootButtonRef}
            type="button"
            className="fm-rootchip"
            data-switched={switchNotice ? true : undefined}
            aria-haspopup="menu"
            aria-expanded={rootMenu !== null}
            aria-label={t("switchFolderNamed", { name: headerName, count: rootCount })}
            title={t("switchFolder")}
            onMouseDown={() => { armedRef.current = rootMenu !== null; }}
            onClick={openRootMenu}
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 6h6l2 2h10v12H3z" />
            </svg>
            <span className="fm-rootchip-name">{headerName}</span>
            <span className="fm-rootchip-hint">{!activeRoot?.session && root?.name && root.name !== headerName ? root.name : ""}</span>
            <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="m4 6 4 4 4-4" />
            </svg>
          </button>
        ) : (
          <span className="fm-rootchip" data-static="true" data-switched={switchNotice ? true : undefined}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 6h6l2 2h10v12H3z" />
            </svg>
            <span className="fm-rootchip-name">{headerName}</span>
          </span>
        )}

        {remoteReadOnly ? <span className="fm-topbar-note" role="status">{t("remoteReadOnly")}</span> : null}

        {syncInfo?.state === "repository" && (
          <GitSync key={repoContext?.rootPath} info={syncInfo} t={t} disabled={!git.infoReady || !!git.operation}
            busy={git.operation === "sync"} onRun={git.sync} />
        )}

        <span className="fm-topbar-grow" />
        <div className="fm-topbar-tools">

        <IconButton
          label={prefs.showIgnored ? t("hideIgnored") : t("showIgnored")}
          active={prefs.showIgnored}
          disabled={remoteReadOnly}
          onClick={() => persistPrefs({ showIgnored: !prefs.showIgnored })}
        >
          <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z" />
          <circle cx="12" cy="12" r="3" />
          <path className="fm-eye-slash" pathLength="1" d="M3 3l18 18" />
        </IconButton>
        <IconButton
          label={remoteReadOnly ? t("remoteReadOnly") : !watchAvailable && prefs.watchFiles ? t("watchFallback") : prefs.watchFiles ? t("watchOn") : t("watchOff")}
          active={prefs.watchFiles && !remoteReadOnly}
          disabled={remoteReadOnly}
          onClick={() => persistPrefs({ watchFiles: !prefs.watchFiles })}
        >
          <path d="M4.5 11a7.5 7.5 0 1 1 1.8 6M4 6v5h5M12 8v4l3 2" />
        </IconButton>
        {/*
          Wrap and theme are view preferences, not file actions, so they sit at
          the far right after the toggles that change *what* is listed. Wrap is
          only meaningful for the code view, hence the disabled state elsewhere.
        */}
        <IconButton
          label={wrapLines ? t("wrapOff") : t("wrapOn")}
          active={wrapLines}
          disabled={!sourceVisible}
          onClick={() => persistPrefs({ wrapLines: !wrapLines })}
        >
          <path d="M4 6h16M4 12h11a3 3 0 1 1 0 6h-3l2-2m-2 2 2 2M4 18h4" />
        </IconButton>
        <IconButton label={t("refresh")} busy={refreshing} failed={refreshFailed} onClick={() => { if (!refreshRun.current) { refreshTree(); git.refresh(); } }}>
          <path d="M20 11a8 8 0 0 0-14.9-3.9L3 9" />
          <path d="M3 4v5h5" />
          <path d="M4 13a8 8 0 0 0 14.9 3.9L21 15" />
          <path d="M21 20v-5h-5" />
        </IconButton>
        {/*
          Light/dark follows the host, but a manual override is sometimes the only
          way to read a diff: this only flips the local palette (`data-base`),
          which every rule in this stylesheet is written against.
        */}
        <IconButton
          label={base === "dark" ? t("themeLight") : t("themeDark")}
          onClick={() => {
            const next = base === "dark" ? "light" : "dark";
            setBase(next);
            applyBase(next);
          }}
        >
          {base === "dark"
            ? <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z" />
            : <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>}
        </IconButton>
        </div>
      </header>
      {(draftParked || switchNotice) && !rootMenu && <div className="fm-root-notice" role="status">{draftParked ? t('draftParked') : switchNotice}</div>}
      {globalError && view !== "artifacts" && <div className="fm-workbench-alert" role="alert">{globalError}</div>}

      <div ref={bodyRef} className="fm-body" data-sidebar-position={sidebarPosition} data-resizing={sidebar.dragging || undefined}>
        {view === "artifacts" ? (
          <SessionArtifacts
            t={t}
            locale={hostLocale}
            base={base}
            remoteReadOnly={remoteReadOnly}
            currentPath={activeRoot?.path ?? root?.path ?? null}
            currentName={activeRoot?.name ?? root?.name ?? null}
            roots={roots.map(entry => ({ path: entry.path, name: entry.name }))}
            sidebarOpen={sidebarOpen}
            sidebar={sidebar}
            tablePageSize={prefs.tablePageSize}
            onTablePageSize={size => persistPrefs({ tablePageSize: size })}
            onLink={onLink}
          />
        ) : (
          <>
        <aside
          id="fm-sidebar" className="fm-sidebar" role="tabpanel" hidden={!sidebarOpen}
          style={{ width: sidebar.width }} aria-labelledby={segmentId("fm-sidebar", view)}
        >
          {sidebarOpen ? (
            <>
              {/*
                One header per view: an uppercase title (which view am I in) and
                the actions that belong to it. The body below is the only thing
                that swaps, so the header row never jumps.
              */}
              <div className="fm-side-head">
                <span className="fm-side-title">{view === "git" ? t("sourceControl") : view === "search" ? t("viewSearch") : t("explorer")}</span>
                {view === "files" ? (
                  <span className="fm-side-actions">
                    <IconButton small label={remoteReadOnly ? t("remoteReadOnly") : t("newFile")} disabled={remoteReadOnly}
                      onClick={() => beginEdit({ kind: 'newFile', parent: selectedDirectory })}>
                      <path d="M6 3h8l4 4v14H6z" /><path d="M12 11v6M9 14h6" />
                    </IconButton>
                    <IconButton small label={remoteReadOnly ? t("remoteReadOnly") : t("newFolder")} disabled={remoteReadOnly}
                      onClick={() => beginEdit({ kind: 'newFolder', parent: selectedDirectory })}>
                      <path d="M3 6h6l2 2h10v12H3z" /><path d="M12 12v5M9.5 14.5h5" />
                    </IconButton>
                    <IconButton small label={t("collapseAll")} disabled={!expanded.size} onClick={collapseAll}>
                      <path d="M4 8h16M4 16h16" />
                    </IconButton>
                  </span>
                ) : null}
                {view === "git" && repoContext && (
                  <span className="fm-side-actions">
                    <IconButton small label={t("refresh")} busy={refreshing} failed={refreshFailed} disabled={!!git.operation} onClick={() => { if (!refreshRun.current) { refreshTree(); git.refresh(); } }}>
                      <GitIconPath name="refresh" />
                    </IconButton>
                  </span>
                )}
              </div>

              {view === "git" ? (
                <div className="fm-side-body fm-side-body-flush">
                  {repoContext ? <GitPanel git={git} context={repoContext} segment={gitSegment} onSegment={setGitSegment}
                    selection={activeDiff && { path: activeDiff.path, scope: diffScope }} inspected={activeCommit} locale={hostLocale} t={t}
                    onInspect={commit => openReview({ kind: "commit", commit })}
                    onSelect={item => openReview({ kind: "diff", panel: true, ...item })} /> :
                    <p className="scm-guide">{t(remoteReadOnly ? "remoteReadOnly" : activeRoot?.session ? "sessionGitHint" : "noWorkspaceTitle")}</p>}
                </div>
              ) : view === "search" ? (
                <div className="fm-side-body">
                  <div className="fm-search">
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
                      <circle cx="11" cy="11" r="6" /><path d="m16 16 4 4" />
                    </svg>
                    <input
                      ref={searchInput}
                      value={query}
                      disabled={remoteReadOnly}
                      onChange={(event) => setQuery(event.target.value)}
                      onKeyDown={event => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === 'Escape') setQuery('');
                        if (event.key === 'Enter' && search.hits[0]) openHit(search.hits[0]);
                        if (event.key === 'ArrowDown') document.querySelector<HTMLButtonElement>('.fm-search-hit')?.focus();
                      }}
                      placeholder={t("searchPlaceholder")}
                      aria-label={t("search")}
                    />
                    {query ? <button type="button" aria-label={t("clear")} onClick={() => setQuery("")}>×</button> : null}
                  </div>
                  {searchActive ? <p className="fm-side-caption" role="status">
                    {search.running ? t("searchScanning") : t("searchResultsCount", { count: search.hits.length })}
                  </p> : <p className="fm-side-hint">{t("searchHint")}</p>}
                  {searchActive ? (
                    <div className="fm-search-results" role="group" aria-label={t("search")}>
                      {search.running && !search.hits.length && <Skeleton kind="list" label={t('searchScanning')} />}
                      {search.failed ? <button type="button" className="fm-tbtn" onClick={() => void runSearch(query)}>{t("retry")}</button> :
                        !search.hits.length && !search.running ? <p className="fm-side-hint">{t("searchEmpty")}</p> : null}
                      <WindowList items={search.hits} height={26}>{hit => (
                        <li key={hit.path}>
                          <button type="button" title={hit.path} className="fm-search-hit" onClick={() => void openHit(hit)}>
                            <FileIcon name={hit.name} isDirectory={hit.isDirectory} size={13} />
                            <span className="fm-search-hit-name"><MatchedName name={hit.name} query={query} /></span>
                            <span className="fm-search-hit-dir" dir="rtl">{parentOf(hit.path)}</span>
                          </button>
                        </li>
                      )}</WindowList>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="fm-side-body">
                  {/* 树里这一条筛选只过滤已经加载的目录；整个项目的查找在「搜索」视图。 */}
                  <div className="fm-search">
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
                      <circle cx="11" cy="11" r="6" /><path d="m16 16 4 4" />
                    </svg>
                    <input
                      value={filter}
                      onChange={(event) => setFilter(event.target.value)}
                      onKeyDown={(event) => { if (event.key === "Escape") setFilter(""); }}
                      placeholder={t("filterPlaceholder")}
                      aria-label={t("filterFiles")}
                    />
                    {filter ? <button type="button" aria-label={t("clear")} onClick={() => setFilter("")}>×</button> : null}
                  </div>
                  <div className="fm-side-caption" title={gitSummaryText(gitSummary, t) ?? undefined}>
                    <span>{gitSummaryText(gitSummary, t) ?? t("treeSection")}</span>
                    <span className="fm-side-caption-actions">
                      <IconButton small label={hostLocale === 'zh' ? '单击预览，双击固定' : 'Preview on click, pin on double-click'}
                        active={!!prefs.previewTabs} onClick={() => {
                          if (prefs.previewTabs) for (const tab of documents.tabs) if (tab.preview) documents.patch(tab.file.path, { preview: false });
                          persistPrefs({ previewTabs: !prefs.previewTabs });
                        }}>
                        <rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 10h18M10 5v5" />
                      </IconButton>
                      <IconButton small label={t("expandAll")} disabled={expanding} onClick={() => void expandAll()}>
                        <path d="m8 8 4-4 4 4M8 16l4 4 4-4" />
                      </IconButton>
                    </span>
                  </div>
                  <Tree
                    key={activeRoot?.path}
                    moves={moves}
                    locale={hostLocale} remoteReadOnly={remoteReadOnly}
                    onRename={moves.enabled ? entry => beginEdit({ kind: 'rename', entry }) : undefined}
                    inlineEdit={prompt ? { kind: prompt.kind, label: t('nameLabel'),
                      parent: prompt.kind === 'rename' ? parentOf(prompt.entry.path) : prompt.parent,
                      initialValue: prompt.kind === 'rename' ? prompt.entry.name : '',
                      onCancel: () => setPrompt(null), onSubmit: value => void onPromptSubmit(value) } : undefined}
                    onPreview={prefs.previewTabs ? entry => void openEntry(entry, false, false, true) : undefined}
                    onSearchProject={remoteReadOnly ? undefined : value => {
                      setQuery(value); showView('search'); requestAnimationFrame(() => searchInput.current?.focus());
                    }}
                    onCopyPaths={entries => void copyPath(entries.map(e => e.path).join('\n'))}
                    onOpenMany={async entries => {
                      const revision = revisionRef.current;
                      for (const entry of entries) {
                        const token = openTokenRef.current + 1;
                        await openEntry(entry);
                        if (revision !== revisionRef.current || token !== openTokenRef.current || !documents.get(entry.path)) break;
                        // Let the editor consume its new document before taking another snapshot.
                        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
                        if (revision !== revisionRef.current || token !== openTokenRef.current) break;
                      }
                    }}
                    onComposerFileDrag={!remoteReadOnly && root && activeRoot && window.pluginBridge?.startComposerFileDrag
                      ? (entry) => window.pluginBridge?.startComposerFileDrag?.({
                        workspace: root.path,
                        path: absoluteFullPath(entry.path, activeRoot),
                      }) ?? false
                      : undefined}
                    directories={directories}
                    expanded={expanded}
                    selected={selected}
                    revealRevision={revealRevision}
                    showIgnored={prefs.showIgnored}
                    t={t}
                    filter={filter}
                    onToggle={path => { setSelected(path); toggleDirectory(path); }}
                    onOpen={requestOpen}
                    onRefreshDir={(path) => void loadDirectory(path, true)}
                    onContextMenu={openMenu}
                  />
                  {prefs.showIgnored || !ignoreActive ? null : (
                    <p className="fm-side-hint">{t("ignoredHidden")}</p>
                  )}
                </div>
              )}
            </>
          ) : null}
        </aside>

        {sidebarOpen ? <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("sidebarWidth")}
          aria-controls="fm-sidebar"
          className="fm-gutter" {...sidebar.splitter}
        /> : null}

        <section className="fm-content" aria-label={t("title")}>
          {documentTabs.length || review.tabs.length ? (
            <div ref={stripRef} role="tablist" aria-label={t("openDocuments")} className="fm-document-tabs">
              {documentTabs.map(({ file, dirty: modified, preview }) => {
                const name = baseNameOf(file.path);
                const label = (nameCounts.get(name) ?? 0) > 1 ? `${name} — ${parentOf(file.path) || "."}` : name;
                const active = file.path === openFile?.path && !activeReview;
                const entry = moves.enabled && !isExternalPath(file.path) ? moves.lookup(file.path) : undefined;
                return <div className="fm-file-tab" key={file.path} data-active={active}
                  data-preview={preview || undefined}
                  onAuxClick={event => { if (event.button === 1) { event.preventDefault(); closeTab(file.path); } }}
                  onDoubleClick={() => { if (preview) documents.patch(file.path, { preview: false }); }}
                  data-menu={menu && 'tab' in menu && menu.tab.kind === 'file' && menu.tab.path === file.path || undefined}
                  onContextMenu={event => openTabMenu(event, { kind: 'file', path: file.path })}
                  draggable={!saving && !moving}
                  onDragStart={event => {
                    tabDrag.current = file.path;
                    event.dataTransfer.setData('application/x-fm-tab', 'reorder');
                    event.dataTransfer.effectAllowed = 'move';
                    if (entry && !entry.isDirectory && moves.start(event.dataTransfer, entry)) showView('files');
                  }}
                  onDragEnd={() => { tabDrag.current = undefined; }}
                  onDragOver={event => {
                    if (!tabDrag.current || !event.dataTransfer.types.includes('application/x-fm-tab')) return;
                    event.preventDefault(); event.dataTransfer.dropEffect = 'move'; event.currentTarget.dataset.reorder = 'true';
                  }}
                  onDragLeave={event => { delete event.currentTarget.dataset.reorder; }}
                  onDrop={event => {
                    delete event.currentTarget.dataset.reorder;
                    if (!tabDrag.current || !event.dataTransfer.types.includes('application/x-fm-tab')) return;
                    event.preventDefault(); documents.reorder(tabDrag.current, file.path); tabDrag.current = undefined;
                  }}>
                  <PaneTab id={fileTabId(file.path)} label={label} title={file.path} accessible={label + (modified ? " •" : "")} dirty={modified}
                    icon={<FileIcon name={name} isDirectory={false} size={13} />} active={active} onClick={() => void openEntry({ path: file.path })} />
                  <button type="button" className="fm-tab-close" title={`${t("close")} ${file.path}`} aria-label={`${t("close")} ${file.path}`}
                    disabled={saving || moving} onClick={() => closeTab(file.path)}>×</button>
                </div>;
              })}
              {review.tabs.map(tab => {
                const key = reviewKey(tab);
                const active = key === review.active;
                const path = tab.kind === "diff" ? tab.path : tab.commit.oid;
                const label = tab.kind === "diff" ? baseNameOf(path) : path.slice(0, 7);
                const detail = tab.kind === "commit" ? t("gitCommit") : active && diffEntry && git.changesReady
                  ? t(diffScope === "staged" ? "diffScopeStaged" : "diffScopeWorktree") : t("changes");
                const description = tab.kind === "diff" ? `${path} · ${t("changes")}` : `${path.slice(0, 7)} · ${t("commitDetail")}`;
                return <div className="fm-file-tab" key={key} data-active={active} onContextMenu={event => openTabMenu(event, tab)}
                  onAuxClick={event => { if (event.button === 1) { event.preventDefault(); closeReview(key); } }}
                  data-menu={menu && 'tab' in menu && menu.tab.kind !== 'file' && reviewKey(menu.tab) === key || undefined}>
                  <PaneTab id={reviewTabId(key)} label={label} title={tab.kind === "diff" ? path : `${path} · ${tab.commit.subject}`}
                    accessible={description} detail={detail} icon={<GitIcon name={tab.kind === "diff" ? "changes" : "commit"} size={13} />}
                    active={active} onClick={() => activateReview(key)} />
                  <button type="button" className="fm-tab-close" title={`${t("close")} ${description}`} aria-label={`${t("close")} ${description}`}
                    onClick={() => closeReview(key)}>×</button>
                </div>;
              })}
            </div>
          ) : <div className="fm-document-tabs"><span className="fm-tabs-empty">{t("openDocuments")}</span></div>}

          {(openingPath || activeDiff || (openFile && !activeReview)) && <ContentBar>
            {openingPath ? <span className="fm-bar-title">{baseNameOf(openingPath)}</span> : activeDiff && !relatedDiff ? (
              <span className="fm-bar-title fm-bar-mono" title={activeDiff.path}>{activeDiff.path}</span>
            ) : openFile && <>
              {openFileGit && <span className="git-badge" style={{ color: gitColor(openFileGit.status) }} title={gitTitle(openFileGit, t)}>
                {gitGlyph(openFileGit.status)}
              </span>}
              <button type="button" className="fm-editor-path" title={`${t("copyPath")} · ${displayFilePath}`} aria-label={t("copyPath")}
                onClick={() => void copyPath(displayFilePath)}>{activeRoot?.session ? openFile.path : displayFilePath}</button>
              {options.length > 1 && <Segmented<ViewerMode | "diff"> label={t("viewMode")} panelId="fm-file-view" value={viewMode}
                options={options.map(({ key }) => ({ value: key, label: t(key === "diff" ? "changes" : MODE_LABEL[key]),
                  detail: key === "diff" && openFileGit && (openFileGit.added || openFileGit.deleted) ? `+${openFileGit.added} −${openFileGit.deleted}` : undefined }))}
                onChange={mode => {
                  if (mode === "diff") openDiff(openFile.path);
                  else { dispatchReview({ type: "document" }); changeViewerMode(mode); }
                }} />}
              {!activeReview && <div className="fm-file-tools">
                <span className="fm-editor-fact">{formatSize(openFile.size)}</span>
                {openFile.kind === "text" && <span className="fm-editor-fact">{t(openFile.readOnly ? "readOnly" : saving ? "saving" : dirty ? "dirty" : "saved")}</span>}
                <IconButton small label={t("reload")} onClick={reloadFromDisk} disabled={saving || moving}><GitIconPath name="refresh" /></IconButton>
                {openFile.kind === "text" && <IconButton small label={t("save")} disabled={!dirty || saving || moving || openFile.readOnly} onClick={() => void save()}>
                  <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2zM17 21v-8H7v8M7 3v5h8" />
                </IconButton>}
              </div>}
            </>}
          </ContentBar>}

          <div className="fm-views" id="fm-content-panel" role={activeTabId ? "tabpanel" : undefined} aria-labelledby={activeTabId}>
            <div className="fm-views" id="fm-file-view" role={options.length > 1 ? "tabpanel" : undefined}
              aria-labelledby={options.length > 1 ? segmentId("fm-file-view", viewMode) : undefined}>
              {repoContext && activeCommit && <div className="fm-view">
                <GitCommitDetail oid={activeCommit.oid} graph={activeCommit.graph} locale={hostLocale} {...repoContext} />
              </div>}
              {repoContext && activeDiff && <div className="fm-view">
                <GitPreview key={reviewKey(activeDiff)} path={activeDiff.path} context={repoContext} panel={activeDiff.panel}
                  scope={diffScope} version={git.version} revision={activeDiff.panel ? git.snapshot?.revision : undefined}
                  pending={!!git.operation || (activeDiff.panel && !git.changesReady && !diffUnavailable)}
                  unchanged={activeDiff.panel && git.changesReady && !!git.snapshot && !diffEntry}
                  unavailable={diffUnavailable}
                  onBack={!activeDiff.panel || documents.get(activeDiff.path) || (diffEntry && diffEntry.worktree !== "D" && diffEntry.index !== "D")
                    ? () => void openEntry({ path: activeDiff.path }) : undefined}
                  onScope={(scope: GitScope) => dispatchReview({ type: "scope", key: reviewKey(activeDiff), scope })} onRefresh={git.refresh} t={t} />
              </div>}
              {openingPath && <div className="fm-view" aria-busy="true" aria-label={openingPath}>
                <Skeleton kind={/\.pdf$/i.test(openingPath) ? "page" : /\.(?:csv|tsv|xlsx|db|sqlite)$/i.test(openingPath) ? "table" : "lines"} label={`${t("loading")} ${baseNameOf(openingPath)}`} />
              </div>}
              <div className="fm-view" hidden={!documentVisible || !openFile}>
                <EditorPane file={openFile} visible={documentVisible} base={base} locale={hostLocale} dirty={dirty} saving={saving}
                  activeRoot={fileRoot} workspacePath={root?.path} viewer={viewer} tablePageSize={prefs.tablePageSize} t={t}
                  handleRef={handleRef} restore={documents.active?.editor} onPosition={caret.update} wrap={wrapLines}
                  onDirty={() => { if (openFile && !documents.get(openFile.path)?.dirty) documents.patch(openFile.path, { dirty: true }); }}
                  onSave={() => void save()} onReload={reloadFromDisk} onTablePageSize={size => persistPrefs({ tablePageSize: size })}
                  onLink={onLink} externalChange={externalChange} />
              </div>
            </div>
            {!openFile && !activeReview && !openingPath && root ? (
              <div className="fm-empty">
                <span className="fm-empty-glyph">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3 6h6l2 2h10v12H3z" />
                  </svg>
                </span>
                <h3>{t("emptyWorkspaceTitle")}</h3>
                <p>{t("emptyWorkspaceCopy")}</p>
                <div className="fm-empty-actions">
                  <button type="button" className="fm-tbtn" onClick={() => showView("files")}>{t("viewFiles")}</button>
                  <button type="button" className="fm-tbtn" onClick={() => showView("git")}>{t("changes")}</button>
                </div>
                <div className="fm-empty-kbd">
                  <span>Ctrl+Shift+E</span><span>Ctrl+Shift+F</span><span>Ctrl+Shift+G</span><span>Ctrl+B</span>
                </div>
              </div>
            ) : null}
          </div>
        </section>
          </>
        )}
      </div>
      <ActivityRail
        horizontal
        position={sidebarPosition}
        view={view}
        onView={showView}
        hidden={!sidebarOpen}
        badge={git.changesReady && git.snapshot ? git.snapshot.entries.length : gitSummary?.total ?? 0}
        label={t("workbenchViews")}
        labels={{ files: t("viewFiles"), search: t("viewSearch"), git: t("viewGit"), artifacts: t("viewArtifacts") }}
      >
        <button
          type="button"
          className="fm-rail-btn"
          aria-controls="fm-sidebar"
          aria-label={t(sidebarPosition === "right" ? "moveSidebarLeft" : "moveSidebarRight")}
          title={t(sidebarPosition === "right" ? "moveSidebarLeft" : "moveSidebarRight")}
          onClick={() => persistPrefs({ sidebarPosition: sidebarPosition === "right" ? "left" : "right" })}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <path d={sidebarPosition === "right" ? "M9 4v16" : "M15 4v16"} />
            <path d={sidebarPosition === "right" ? "m14 9-3 3 3 3" : "m10 9 3 3-3 3"} />
          </svg>
        </button>
        <button
          type="button"
          className="fm-rail-btn"
          aria-expanded={sidebarOpen}
          aria-controls="fm-sidebar"
          aria-label={t("toggleSidebar")}
          title={`${t("toggleSidebar")} · Ctrl+B`}
          onClick={() => persistPrefs({ treeCollapsed: !prefs.treeCollapsed })}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <path d={sidebarPosition === "right" ? "M15 4v16" : "M9 4v16"} />
          </svg>
        </button>
      </ActivityRail>

      <StatusBar
        t={t}
        branch={syncInfo?.state === "repository" ? syncInfo.branch || gitSummary?.branch || null : gitSummary?.branch ?? null}
        upstream={syncInfo?.upstream ?? null}
        ahead={syncInfo?.ahead ?? null}
        behind={syncInfo?.behind ?? null}
        watching={remoteReadOnly || !root ? null : prefs.watchFiles && watchAvailable}
        watchLabel={!prefs.watchFiles ? t("statusNotWatching") : t(watchAvailable ? "statusWatching" : "statusPolling")}
        cursor={sourceVisible ? caret : undefined} kind={kind}
      />

      {menu ? (
        <ContextMenu x={menu.x} y={menu.y} entries={menuEntries(menu)} onClose={reason => {
          setMenu(null);
          if (reason === 'escape') menu.trigger.focus({ preventScroll: true });
        }} />
      ) : null}

      {/* 组的文件夹菜单：只有一个 root（或老宿主不给组信息）时它根本不会被打开。 */}
      {rootMenu ? (
        <ContextMenu
          x={rootMenu.x}
          y={rootMenu.y}
          entries={rootMenuEntries()}
          onClose={closeRootMenu}
        />
      ) : null}

      {ready && !root && view !== "artifacts" ? (
        <div className="absolute inset-0 flex items-center justify-center" style={{ background: "var(--bg)" }}>
          <div className="max-w-[32ch] text-center">
            <div className="mb-1 text-[15px] font-medium" style={{ color: "var(--fg)" }}>
              {t("noWorkspaceTitle")}
            </div>
            <div className="text-[12.5px] leading-relaxed" style={{ color: "var(--muted)" }}>
              {t("noWorkspaceCopy")}
            </div>
            <button className="art-open" onClick={() => showView("artifacts")}>{t("viewArtifacts")}</button>
          </div>
        </div>
      ) : null}

      {guard ? (
        <ConfirmDialog
          title={t("dirtyPromptTitle")}
          body={guard.body}
          busy={saving}
          actions={[
            {
              label: t("cancel"),
              onPick: () => {
                pendingRef.current = null;
                setGuard(null);
              },
            },
            {
              label: t("discardAndSwitch"),
              variant: "danger",
              onPick: () => {
                const next = pendingRef.current;
                pendingRef.current = null;
                setGuard(null);
                // Discard only as part of the requested close, reload or workspace reset.
                next?.();
              },
            },
            {
              label: t("saveAndSwitch"),
              variant: "primary",
              onPick: () => {
                const next = pendingRef.current;
                const paths = guard.paths;
                void (async () => {
                  for (const path of paths) {
                    if (pendingRef.current !== next) return;
                    if (documents.get(path)?.dirty && !await save(undefined, path)) break;
                  }
                  if (pendingRef.current !== next) return;
                  pendingRef.current = null;
                  setGuard(null);
                  if (paths.every(path => !documents.get(path)?.dirty)) next?.();
                })();
              },
            },
          ]}
        />
      ) : null}

      {conflict ? (
        <ConfirmDialog
          title={t("conflictTitle")}
          body={t("conflictBody", { name: conflict.path })}
          actions={[
            { label: t("cancel"), onPick: () => setConflict(null) },
            {
              label: t("discardAndSwitch"),
              variant: "danger",
              onPick: () => {
                setConflict(null);
                void openEntry({ path: conflict.path }, false, true);
              },
            },
            {
              label: t("overwrite"),
              variant: "primary",
              onPick: () => {
                const current = conflict;
                setConflict(null);
                void save({ mtimeMs: current.mtimeMs, size: current.size }, current.path);
              },
            },
          ]}
        />
      ) : null}

      {confirmDelete ? (
        <ConfirmDialog
          title={t("deleteTitle")}
          body={t(confirmDelete.entry.isDirectory ? "deleteBodyDir" : "deleteBodyFile", {
            name: confirmDelete.entry.name,
          })}
          actions={[
            { label: t("cancel"), onPick: () => setConfirmDelete(null) },
            {
              label: t("delete"),
              variant: "danger",
              onPick: () => {
                // 先把状态摘出来再清空：onPick 里 confirmDelete 已经是闭包里的旧值。
                const current = confirmDelete.entry;
                setConfirmDelete(null);
                void runDelete(current);
              },
            },
          ]}
        />
      ) : null}

    </div>
  );
}

function MatchedName({ name, query }: { name: string; query: string }) {
  const needle = query.trim().toLowerCase();
  const start = name.toLowerCase().indexOf(needle);
  if (!needle || start < 0) return <>{name}</>;
  return <>{name.slice(0, start)}<mark>{name.slice(start, start + needle.length)}</mark>{name.slice(start + needle.length)}</>;
}

function PaneTab({ id, label, title, active, onClick, accessible, detail, dirty, icon }: {
  id: string; label: string; title?: string; active: boolean; onClick: () => void; accessible?: string;
  detail?: string; dirty?: boolean; icon?: React.ReactNode;
}) {
  return <button type="button" role="tab" id={id} aria-controls="fm-content-panel" aria-selected={active} aria-label={accessible ?? label} tabIndex={active ? 0 : -1}
    title={title ?? label} className="fm-tab" onClick={onClick} onKeyDown={event => nextTab(event)?.click()}>
    {icon}<span className="fm-tab-name">{label}</span>{dirty && <span className="fm-dirty-dot" aria-hidden="true" />}
    {detail && <span className="fm-tab-detail">{detail}</span>}
  </button>;
}


/** 菜单里的「当前就在看这个」：与树里的展开箭头同一套线条风格。 */
function CheckGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m4 12 5 5L20 6" />
    </svg>
  );
}

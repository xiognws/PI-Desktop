/**
 * 视图 ↔ 插件主进程的通道契约。这里是唯一真相来源：
 * 任何一侧改字段，都从改这个文件开始。
 *
 * 全部经 window.pluginBridge.invoke("fm.*", payload) 转发到 main.js 的
 * onPanelInvoke。宿主对自定义通道的超时是 30s，所以遍历类操作一律分页。
 */

import type { ProjectWorkspace } from "./roots";
import type { EditorKind } from "./editors";
import type { T } from "../i18n";

/**
 * 一行要显示的 git 状态（0.7.0）。文件上是它自己的状态，目录上是整个子树的
 * 汇总（changed = 子树里受影响的文件数）。没有变化 / 这里没有 git 时整列为 null。
 *
 * status 的取值刻意与 git 的两列状态分开：porcelain 的 XY 组合有十几种，界面
 * 只需要「这行发生了什么」这一种说法，其余细节（暂存没暂存、是不是全新文件）
 * 放在 staged / untracked 两个布尔里。
 */
export type GitStatusKind =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "conflicted"
  | "typechange";

export type GitEntryStatus = {
  status: GitStatusKind;
  /** 暂存区里也有这份改动（git 的 X 列）。 */
  staged: boolean;
  /** 全新文件、git 还不认识（porcelain 的 ??）。 */
  untracked: boolean;
  /** 相对 HEAD 的增删行数；未跟踪文件没有（git 不知道它以前长什么样）。 */
  added: number;
  deleted: number;
  /** 只有目录才有：这个子树里受影响的文件数。 */
  changed?: number;
};

export type FileEntry = {
  name: string;
  path: string;
  isDirectory: boolean;
  directoryId?: string;
  size?: number;
  mtimeMs: number;
  ignored: boolean;
  isSymlink: boolean;
  /** 符号链接指向根目录之外：不展开、不可读。 */
  outside: boolean;
  /** git 状态徽标；没有变化就是 null（不是 absent，形状是固定的）。 */
  git: GitEntryStatus | null;
};

/** 列表响应里那句「多少处改动」；没有 git / 不是仓库时 available 为 false。 */
export type GitSummary = {
  available: boolean;
  branch?: string | null;
  counts?: { modified: number; added: number; deleted: number; renamed: number; conflicted: number };
  total?: number;
  /** 变化太多，状态输出被截断了：徽标可能不全。 */
  truncated?: boolean;
};

export type DiffLine = {
  type: "add" | "del" | "ctx" | "note";
  text: string;
  oldLine: number | null;
  newLine: number | null;
};

export type DiffHunk = {
  header: string;
  /** @@ 头后面那段上下文（git 放的是所在函数名）。 */
  section: string;
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
};

export type DiffSection = {
  /** worktree = 暂存区 → 工作区；staged = HEAD → 暂存区。 */
  scope: "worktree" | "staged";
  /** diff --git / new file mode 这类文件头信息。 */
  meta: string[];
  hunks: DiffHunk[];
  binary: boolean;
  truncated?: boolean;
};

export type GitDiffResponse =
  | {
      ok: true;
      path: string;
      /** none = 这个文件没有改动；binary / tooLarge 另有说明。 */
      kind: "text" | "none" | "binary" | "tooLarge";
      untracked: boolean;
      addedLines: number;
      deletedLines: number;
      sections: DiffSection[];
      truncated: boolean;
      status?: GitEntryStatus | null;
      limit?: number;
      size?: number;
    }
  | Failure;

export type Failure = { ok: false; code: string; message: string };

/**
 * Which repository a source-control view is looking at. Every `fm.git.*` call
 * takes it, and the host re-derives the same context on its side, so a stale
 * one is refused instead of silently acting on another folder.
 */
export type RepoContext = { workspacePath: string; rootPath: string; projectId?: string };

export type SidebarPosition = "left" | "right";

export type Prefs = {
  splitRatio: number;
  /** Fixed sidebar width; unset for installations with only the legacy ratio. */
  sidebarWidth?: number | null;
  /** Which side of the workbench body holds the sidebar (and aligns the bottom activity bar). */
  sidebarPosition?: SidebarPosition;
  /**
   * 侧栏文件列表是否收起。宿主请求打开文件时会强制收起并持久化；
   * splitRatio 照旧保留，重新展开时按原宽度恢复。
   */
  treeCollapsed: boolean;
  showIgnored: boolean;
  /**
   * 监听外部改动并自动刷新（0.8.0）。关掉之后回到「只有手动刷新」——两个按钮都
   * 一直在，监听只是省掉那一下点击。
   */
  watchFiles: boolean;
  /**
   * 自动换行。视图偏好，跟着 prefs 落盘；切换只重配置编辑器的 compartment，
   * 不重建文档（撤销历史与光标都留着）。
   */
  wrapLines?: boolean;
  previewTabs?: boolean;
  mdPreview: boolean;
  /** CSV/TSV 默认打开为表格还是源码。 */
  csvTable: boolean;
  /** JSON 默认打开为折叠树还是源码。 */
  jsonTree: boolean;
  /** 表格每页行数（100–5000，100 的整数倍；默认 1000）。 */
  tablePageSize: number;
  /**
   * 项目组里「当前在看哪个 folder root」的记忆：projectKey → 绝对路径。
   * projectKey = `p:<projectId>`（宿主给了 projectId 时）或 `r:<主根路径>`；
   * 值必须命中宿主当前给的 roots 才被信任，否则退回主根；最多 20 条，按最近
   * 写入做 LRU 淘汰（都在 main.js 的 sanitizePrefs / selectedRootOf 里）。
   */
  projectRoots: Record<string, string>;
};

export type Limits = {
  maxReadBytes: number;
  maxWriteBytes: number;
  maxListEntries: number;
};

/**
 * 首次握手：项目组（与 workspace.get 同一个形状——path/name 是组的**主根**）、
 * 当前偏好、上限与忽略规则文件名。「当前在看哪个 folder root」不在这个字段里：
 * 它是 prefs.projectRoots 里的记忆，视图与主进程都用同一套规则从它推导基点。
 */
export type HelloResponse = {
  ok: true;
  root: ProjectWorkspace | null;
  limits: Limits;
  ignoreFiles: string[];
  /** 监听能力：不能监听时视图不给一个永远没反应的开关。 */
  watch: WatchCapability;
  capabilities?: { openHtmlInBrowser?: boolean };
  prefs: Prefs;
};

export type ListResponse = {
  ok: true;
  nextCursor?: string | null;
  path: string;
  entries: FileEntry[];
  truncated: boolean;
  /** 项目里存在生效的忽略规则；false 表示「无规则，全部展示」。 */
  ignoreActive: boolean;
  /** 整个工作区的改动概览（供头部那一句用）；没有 git 时 available 为 false。 */
  git: GitSummary;
  /** Opt-in fast path: fm.listGit returns badges for these already validated entries. */
  gitTicket?: string;
};

export type ListingBadges = {
  ok: true;
  git: GitSummary;
  badges: [string, GitEntryStatus][];
};

export type TextRead = {
  ok: true;
  kind: "text";
  path: string;
  text: string;
  eol: "lf" | "crlf";
  bom: boolean;
  size: number;
  mtimeMs: number;
  /** 这个文件相对 HEAD 的 git 状态（0.7.0）；没有变化或这里没有 git 时是 null。 */
  git: GitEntryStatus | null;
  /**
   * 工作簿预览（xlsx）的截断信息：主进程不拼提示文案——它不知道界面语言，
   * 只回标志与上限数字，由视图按 i18n 渲染。
   */
  workbook?: {
    /** 命中「表数 / 行数 / 列数 / 单元格数 / 文本长度」上限之一。 */
    truncated?: boolean;
    /** 工作簿里列了某张表，但它的部件缺失或超出解压上限：读不全，不是空表。 */
    incomplete?: boolean;
    limits?: { sheets: number; rows: number; cols: number };
  };
};

/**
 * 图片、音视频和 PDF 把字节以 data URI 带过来——面板是 file:// 的沙箱页，
 * 没有文件系统，相对路径只会指回视图自己。
 */
export type DataRead = {
  ok: true;
  kind: "image" | "media" | "pdf";
  path: string;
  size: number;
  mtimeMs: number;
  /** image/png、video/mp4、application/pdf 这类；视图据此选对应查看器。 */
  mime: string;
  dataUri: string;
};

/** 超过该类型的体积上限；limit 是具体的字节数，UI 直接显示给用户。 */
export type TooLargeRead = {
  ok: true;
  kind: "tooLarge";
  path: string;
  size: number;
  mtimeMs: number;
  limit: number;
};

/** zip / apk / exe 这类没有可预览形态的文件。 */
export type BinaryRead = {
  ok: true;
  kind: "binary";
  path: string;
  size: number;
  mtimeMs: number;
};

/** 数据库头部读出来的概览（不含内容——真正的取数走 fm.sqlite.*，一次一页）。 */
export type SqliteInfo = {
  size: number;
  pageSize: number;
  pageCount: number;
  encoding: "utf-8" | "utf-16le" | "utf-16be";
  journalMode: "wal" | "rollback";
  schemaVersion: number;
  libraryVersion: number;
  /** 旁边有 -wal 文件：可能有还没合并回去的改动，显示的内容未必是最新。 */
  hasWal: boolean;
  hasJournal: boolean;
};

export type SqliteObject = {
  /** table | view | index | trigger */
  type: string;
  name: string;
  tableName: string;
  sql: string | null;
};

export type SqliteColumn = {
  name: string;
  type: string;
  pk: boolean;
  notNull: boolean;
};

/** SQLite 文件：只带头部信息，字节留在主进程里。 */
export type SqliteRead = {
  ok: true;
  kind: "sqlite";
  path: string;
  size: number;
  mtimeMs: number;
  /** 宿主运行时有没有 node:sqlite；没有就只能看概览。 */
  available: boolean;
  info: SqliteInfo;
};

export type ReadResponse = (TextRead | DataRead | TooLargeRead | BinaryRead | SqliteRead) & { readOnly?: boolean };

export type SqliteOpenResponse = {
  ok: true;
  path: string;
  info: SqliteInfo;
  objects: SqliteObject[];
};

export type SqliteRowsResponse = {
  ok: true;
  path: string;
  object: string;
  kind: "table" | "view";
  columns: SqliteColumn[];
  /** 单元格一律是字符串或 null（null 才是 SQL 的 NULL）。 */
  rows: (string | null)[][];
  page: number;
  pageSize: number;
  hasMore: boolean;
  /** max(rowid) 的估算，不是精确行数（精确 COUNT(*) 在大表上是全表扫描）。 */
  estimate: number | null;
  hasRowid: boolean;
};

export type SqliteQueryResponse = {
  ok: true;
  path: string;
  columns: SqliteColumn[];
  rows: (string | null)[][];
  truncated: boolean;
  elapsedMs: number;
};

export type SqliteRowsRequest = {
  path: string;
  object: string;
  page: number;
  pageSize: number;
  orderBy?: string;
  direction?: "asc" | "desc";
};

export type SqliteQueryRequest = { path: string; sql: string; limit: number };

export type WriteOk = { ok: true; mtimeMs: number; size: number };

export type ConflictFailure = {
  ok: false;
  code: "CONFLICT";
  message: string;
  mtimeMs: number;
  size: number;
};

export type WriteResponse = WriteOk | ConflictFailure | Failure;

export type EntryResponse = { ok: true; entry: FileEntry | null } | Failure;
export type DeleteResponse = { ok: true } | Failure;

export type SearchHit = { name: string; path: string; isDirectory: boolean };

export type SearchResponse = {
  ok: true;
  matches: SearchHit[];
  nextCursor: string | null;
  done: boolean;
  scanned: number;
};

export type PrefsResponse = { ok: true; prefs: Prefs } | Failure;

/**
 * 外部改动的增量（0.8.0）。视图拿着上次的 revision 来问，主进程只回「这之后变了
 * 哪些根相对路径」。
 *
 * 没有推送通道（宿主只给 ui.showToast 这类单向通知），所以是这个形状：主进程负责
 * 用 fs.watch 盯着，视图低频来取。
 */
export type WatchResponse = {
  ok: true;
  /** 这个运行时能不能监听；false 时视图把「自动刷新」开关显示成不可用。 */
  available: boolean;
  /** 游标：下次带着它来问。 */
  revision: number;
  /** 变了哪些路径（根相对）。空串 = 只知道根底下有东西变了（平台没给文件名）。 */
  changed: string[];
  /** 游标已经落到有界历史之外：可能还有没看到的，视图据此做一次保守刷新。 */
  stale: boolean;
};

/** 首次握手里的监听能力（视图据此决定开关是否可用）。 */
export type WatchCapability = { available: boolean };

/**
 * 「通过…打开」的编辑器候选（0.9.0）。
 *
 * 主进程探测这台机器上真实存在的编辑器（注册表 App Paths / StartMenuInternet、
 * PATH、少数固定安装位置），按**日期**缓存一天并落盘，多个实例共享同一次探测。
 * 视图只拿到 id、显示名与种类：可执行文件路径留在主进程，视图指定不了要跑什么。
 * kind 由主进程标注（它才知道 Chrome 是浏览器），视图据此决定适用面。
 */
export type EditorOption = {
  id: string;
  label: string;
  kind: EditorKind;
};

export type EditorsResponse = {
  ok: true;
  /** win32 / darwin / linux：视图据此在文案里说「用默认应用」还是「用…打开」。 */
  platform: string;
  /** 这份探测结果属于哪一天（YYYY-MM-DD）。 */
  stamp: string;
  editors: EditorOption[];
} | Failure;

export type OpenWithRequest = {
  path: string;
  /** 编辑器 id，必须来自 fm.editors 的返回。 */
  id: string;
};

export type OpenWithResponse = { ok: true; editor: EditorOption } | Failure;

export type ReadRequest = {
  path: string;
  /**
   * 宿主请求打开的项目之外绝对路径（会话临时目录 / 附件）：显式声明后主进程
   * 只查黑名单与 realpath，不再要求路径落在项目根内。
   */
  external?: boolean;
};

export type WriteRequest = {
  path: string;
  text: string;
  expectedMtimeMs: number;
  expectedSize: number;
  eol: "lf" | "crlf";
  bom: boolean;
  /** 同 ReadRequest.external：项目之外的绝对路径，主进程按外部路径解析。 */
  external?: boolean;
};

/** CONFLICT 是带当前磁盘状态的失败，需要 discriminated 检查而不是比 code。 */
export function isConflict(response: WriteResponse): response is ConflictFailure {
  return !response.ok && response.code === "CONFLICT" && "mtimeMs" in response;
}

export const channels = {
  hello: "fm.hello",
  workspace: "fm.workspace",
  prefsGet: "fm.prefs.get",
  prefsSet: "fm.prefs.set",
  list: "fm.list",
  listGit: "fm.listGit",
  read: "fm.read",
  write: "fm.write",
  create: "fm.create",
  rename: "fm.rename",
  move: "fm.move",
  delete: "fm.delete",
  search: "fm.search",
  sqliteOpen: "fm.sqlite.open",
  sqliteRows: "fm.sqlite.rows",
  sqliteQuery: "fm.sqlite.query",
  gitDiff: "fm.git.diff",
  watch: "fm.watch",
  editors: "fm.editors",
  openWith: "fm.openWith",
} as const;
/** 把失败响应统一成人话，供 UI 直接展示。 */
export function failureMessage(failure: Failure, t: T): string {
  switch (failure.code) {
    case "REMOTE_READ_ONLY":
      return t("remoteReadOnly");
    case "REMOTE_UNSUPPORTED":
    case "HOST_VERSION_MISMATCH":
      return t("remoteUpgrade");
    case "WORKSPACE_CHANGED":
      return t("workspaceChanged");
    case "REMOTE_PATH_FORBIDDEN":
      return t("errDenied");
    case "NO_WORKSPACE":
      return t("noWorkspace");
    case "DENIED_PATH":
      return t("errDenied");
    case "ESCAPE":
    case "ABSOLUTE_PATH":
    case "SYMLINK_ESCAPE":
      return t("errEscape");
    case "EXISTS":
      return t("errExists");
    case 'STALE_MOVE':
      return t('staleMove');
    case "INVALID_NAME":
      return t("errName");
    case "TOO_LARGE":
      return t("tooLarge");
    case "READ_ONLY":
      // 工作簿这类「派生文本」的文件：主进程拒绝写回，界面上也不该有入口。
      return t("readOnly");
    case "CONFLICT":
      return t("conflictTitle");
    case "NOT_FOUND":
      return t("errNotFound");
    case "UNSUPPORTED":
      return t("errUnsupported");
    case "NOT_SQLITE":
      return t("sqliteNotADatabase");
    case "SQLITE_UNAVAILABLE":
      return t("sqliteUnavailable");
    case "SQLITE_BROKEN":
      return t("sqliteBroken");
    case "SQLITE_SQL_EMPTY":
      return t("sqliteSqlEmpty");
    case "SQLITE_SQL_TOO_LONG":
      return t("sqliteSqlTooLong");
    case "SQLITE_SQL_MULTIPLE":
      return t("sqliteSqlMultiple");
    case "SQLITE_SQL_NOT_READ_ONLY":
      return t("sqliteSqlReadOnly");
    case "SQLITE_NO_SUCH_OBJECT":
      return t("sqliteNoSuchObject");
    case "SQLITE_OFFSET_LIMIT":
      return t("sqliteOffsetLimit");
    case "GIT_UNAVAILABLE":
      return t("gitUnavailable");
    default:
      // SQLITE_SQL_ERROR 走这里：引擎自己的报错（no such table: …）就是最有用的文案
      return failure.message || failure.code;
  }
}

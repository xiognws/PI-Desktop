/**
 * 宿主「打开这个文件」请求的投递路径。
 *
 * 宿主只用两条路径递同一条请求，视图两条都要接住：
 *   ① 视图入口 URL 的查询串 `?piViewOpen=<encodeURIComponent(path)>`
 *      ——宿主加载 views/index.html 时附上，挂载时同步读一次；这是唯一不会
 *        和页面抢跑的通道：还没跑起来的文档收不到事件，但一定读得到自己的 URL。
 *   ② preload 推送 `pi-plugin-panel-event:view:open`，payload 是 `{ path }`
 *      ——用于视图已经加载完成之后的实时更新（宿主在页面加载完成前不会推送，
 *        而是改写 URL 重新加载，所以这里不会漏掉任何一次请求）。
 *
 * 两条路径带去重：入口查询串与紧随其后的同一条推送只算一次。重复到达的请求
 * 不会第二次打开文件，也就不会用脏缓冲守卫再问用户一遍。
 *
 */

import { on } from "./bridge";

/** preload 剥掉 `pi-plugin-panel-event:` 前缀后交给 bridge.on 的事件名。 */
export const HOST_OPEN_EVENT = "view:open";

/** 宿主附加在视图入口 URL 上的一次性载荷名。 */
export const HOST_OPEN_QUERY_KEY = "piViewOpen";

export type HostOpenRequest = {
  path: string;
  requestId?: string;
};

/**
 * 绝对路径判定：POSIX 根、Windows 盘符、UNC 前缀。其余一律按项目内相对路径。
 * 三种形态与宿主侧的约定一致（会话临时目录 / 附件走的就是绝对路径）。
 */
export function isExternalPath(candidate: string): boolean {
  return (
    candidate.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(candidate) ||
    candidate.startsWith("\\\\")
  );
}

/** 入口查询串 → 打开路径；没有载荷时返回 null。宿主给的是 encodeURIComponent 后的值。 */
export function readInitialOpenPath(search: string): string | null {
  if (!search) return null;
  let raw: string | null;
  try {
    raw = new URLSearchParams(search).get(HOST_OPEN_QUERY_KEY);
  } catch {
    return null;
  }
  return typeof raw === "string" && raw.trim() ? raw : null;
}

/** payload → 打开请求；形状不对的一律忽略（宿主加新字段不该弄坏旧视图）。 */
export function readOpenRequest(payload: unknown): HostOpenRequest | null {
  if (!payload || typeof payload !== "object") return null;
  const candidate = payload as { path?: unknown; requestId?: unknown };
  if (typeof candidate.path !== "string" || !candidate.path.trim()) return null;
  return { path: candidate.path, requestId: typeof candidate.requestId === "string" ? candidate.requestId : undefined };
}

/**
 * 「源代码管理 → 历史」的位置。它不是文件路径：宿主的会话上下文卡片（插件主进程
 * 经 `pi.ui.revealView` 发出）用它打开历史页，`commit` 可选中一条提交，`request`
 * 只让重复点击成为一次新的投递。
 */
export const GIT_HISTORY_LOCATION = "pi-file-manager:git/history";

export type GitHistoryRequest = { commit: string | null };

const COMMIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** 历史页位置 → 请求；其余一切（包括所有文件路径）返回 null。 */
export function readGitHistoryRequest(location: string): GitHistoryRequest | null {
  const query = location.indexOf("?");
  const base = query < 0 ? location : location.slice(0, query);
  if (base !== GIT_HISTORY_LOCATION) return null;
  let commit: string | null = null;
  try {
    commit = new URLSearchParams(query < 0 ? "" : location.slice(query + 1)).get("commit");
  } catch {
    commit = null;
  }
  return { commit: commit && COMMIT_OID.test(commit) ? commit : null };
}

/**
 * 订阅两条投递路径，把去重后的请求交给 onRequest。返回取消函数。
 */
export function watchHostOpenRequests(
  onRequest: (request: HostOpenRequest) => void,
): () => void {
  const fromQuery = readInitialOpenPath(window.location.search);
  let lastId = new URLSearchParams(window.location.search).get("piViewOpenRequestId");

  // ② 先订阅：推送是「过了这村没这店」的，晚一步就永远收不到。
  const unsubscribe = on(HOST_OPEN_EVENT, (payload) => {
    const request = readOpenRequest(payload);
    if (!request || (request.requestId && request.requestId === lastId)) return;
    lastId = request.requestId ?? null;
    onRequest(request);
  });

  // ① 查询串同步读掉；它比同一条推送先到，所以推送会被去重挡下。
  if (fromQuery) onRequest({ path: fromQuery });

  return () => unsubscribe();
}

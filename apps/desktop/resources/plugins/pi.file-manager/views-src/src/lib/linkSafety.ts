/**
 * 链接协议白名单。
 *
 * 预览里点链接不能真的导航：视图一旦离开插件页面就回不来了。通过白名单的
 * http(s)/mailto 由 `fm.link.open` 交给宿主 `shell.openExternal` 在系统浏览器
 * 打开（manifest 申报了 `shell.openExternal`）；这条白名单是插件侧的第一道闸，
 * 宿主侧还会按同一口径再校验一次。危险协议（javascript: / data: / vbscript: 等）
 * 直接标为不支持，点击时只把地址告诉用户。
 */

const SAFE = /^(?:https?:|mailto:)/i;
const UNSAFE_SCHEME = /^(?:javascript|data|vbscript|file|blob):/i;

export function isSafeLink(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (UNSAFE_SCHEME.test(trimmed)) return false;
  // 相对路径在 file:// 下没有意义，也不允许当作可点击链接。
  if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return false;
  return SAFE.test(trimmed);
}

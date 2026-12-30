/**
 * 把预览里的链接交给系统浏览器（issue #2）。
 *
 * 视图是沙箱页：它自己既不能导航（导航出去就回不来），也不能调起系统程序。
 * 因此走插件主进程的 `fm.link.open`，由主进程调宿主 `pi.shell.openExternal`——
 * 那条 API 在宿主侧会再校验一次协议（只放行 http(s)/mailto）并写审计日志，
 * manifest 里申报的 `shell.openExternal` 权限是它的门。
 *
 * 失败（宿主不支持、没有权限、被拒绝）由调用方降级成「把地址告诉用户」的提示，
 * 所以这里只负责把结果变成抛错。
 */

import { invoke } from "./bridge";

type HostResponse = { ok?: boolean; message?: string } | undefined;

export async function openExternalLink(url: string): Promise<void> {
  const response = await invoke<HostResponse>("fm.link.open", { url });
  if (response && response.ok === false) {
    throw new Error(response.message ?? "the host refused to open the link");
  }
}

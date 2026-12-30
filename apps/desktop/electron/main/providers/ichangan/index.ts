/**
 * 小i（iChangan / 长安 AI 助手）作为一个内置 provider。
 *
 * 与 WorkBuddy 的差别只有凭据来源：
 *
 * - WorkBuddy：bridge 直接读桌面端落盘的登录态。
 * - iChangan：客户端是 Electron 外壳，AI 能力在服务端（mas.changan.com.cn，
 *   后端是 RAGFlow）。它的登录令牌是 **内存里的会话 cookie**（EacAccessToken），
 *   不落盘，磁盘上的 Cookies 库里查不到，所以 gateway 只能通过 CDP 从正在运行的
 *   客户端里读。
 *
 * 由此带来的两个前提，都由 `gateway.cjs` 自己处理，上层无需感知：
 *
 * 1. 客户端必须以 `--remote-debugging-port` 启动才能读到 cookie。重启客户端
 *    不会丢登录（SSO 会恢复会话），所以 gateway 发现端口不通时可以自行拉起。
 * 2. 令牌会过期。gateway 每次请求前校验一次，过期就重新读，拿不到就返回明确的
 *    未登录状态，而不是把 401 当成上游错误。
 *
 * 这个 provider 不需要用户粘任何 API key：上游请求所需的三个常量
 * （Authorization / apim-appcode-key / appId）是 iChangan 前端 bundle 里
 * 写死的公共值，由 gateway 自己带上；真正决定「是谁在问」的是用户的 SSO 令牌。
 */
import type { InAppProvider } from "../types.ts";

import { existsSync } from "node:fs";

export const ICHANGAN_PRODUCT = "ichangan";

/** 网关在 `/healthz` 上报告的服务名，用于 adoption 认出自己。 */
export const ICHANGAN_SERVICE = "pi-ichangan-connect";

/**
 * 本应用网关抢占的 loopback 端口。
 *
 * 与 WorkBuddy 的 18795、插件的 18765 都错开：若两个 provider 落在同一端口，
 * adoption 无法区分「我们的进程走丢了」和「别人的进程占了这个号」。
 */
export const ICHANGAN_GATEWAY_PORT = 18805;

/** iChangan 默认的远程调试端口，gateway 用它读取登录 cookie。 */
export const ICHANGAN_DEBUG_PORT = 9222;

export const ichanganProvider: InAppProvider = {
  id: ICHANGAN_PRODUCT,
  label: "小i（iChangan）",
  defaultPort: ICHANGAN_GATEWAY_PORT,
  healthPath: "/healthz",
  // 网关按 `/<product>/v1/...` 暴露 OpenAI 兼容接口。
  openaiBasePath: `/${ICHANGAN_PRODUCT}/v1`,
  product: ICHANGAN_PRODUCT,
  service: ICHANGAN_SERVICE,
  // 默认关闭：启用它意味着带调试端口重启用户的长安客户端，这种侵入动作必须由
  // 用户在设置里主动点开，不能随应用启动偷偷发生。
  defaultEnabled: false,
  // 有意不声明 creditsPath：iChangan 没有积分体系，宁可让界面显示「不可用」，
  // 也不要伪造一个 0 余额。
  statusPath: `/${ICHANGAN_PRODUCT}/v1/status`,
};

/**
 * 找 iChangan 客户端本体。
 *
 * 只决定「能否读到登录态」，不决定网关能否启动：找不到时网关照样起来、照样暴露
 * 模型目录，只是状态会报 missing。这样用户看到的是「客户端没找到」，而不是一个
 * 没头没脑的 401。
 */
export function resolveIchanganExe(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidates: string[] = [];
  const override = (env.PI_ICHANGAN_EXE ?? "").trim();
  if (override !== "") candidates.push(override);
  for (const root of [env["ProgramFiles(x86)"], env.ProgramFiles]) {
    if (root === undefined || root === "") continue;
    candidates.push(`${root}\\Weaver\\iChangan\\iChangan.exe`);
  }
  // 兜底：默认安装位置。ProgramFiles 变量在部分受限环境里为空。
  candidates.push("C:\\Program Files (x86)\\Weaver\\iChangan\\iChangan.exe");
  return candidates.find((candidate) => existsSync(candidate));
}

export default ichanganProvider;

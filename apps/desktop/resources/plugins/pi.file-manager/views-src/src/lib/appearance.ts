/**
 * 主题、语言与界面字号。
 *
 * 嵌入态（右侧工作面板里的 WebContentsView）**收不到**宿主的
 * `appearance:changed` 事件——preload 在 isEmbeddedPanel() 时提前 return，
 * 既不注入窗口 chrome 也不广播事件（plugin-panel.ts:334，且
 * PluginPanelHost.broadcast 只遍历独立窗口）。所以这里以轮询为准，
 * 同时保留事件订阅，便于将来宿主补上或本页被放进独立窗口时立刻生效。
 *
 * 界面字号只映射成 lib/typeScale.ts 的离散档位：宿主已经把 docked 插件页
 * 按 fontScale × windowZoom 整页缩放过，这里再乘一次 fontScale 就是双重放大。
 */

import { invoke, on } from "./bridge";
import { applyTypeTier, typeTierOf, type TypeTier } from "./typeScale";

export type Appearance = {
  theme?: string;
  base?: "light" | "dark" | "system";
  locale?: string;
  /**
   * 宿主的界面字号（D343）。宿主正在给 `getAppearance` 补这个字段
   * （PluginAppearance.fontScale），插件依赖的 SDK 类型里暂时没有，所以按
   * unknown 收进来、交给 typeTierOf 收窄；缺字段时视为 1，字号保持默认档。
   */
  fontScale?: unknown;
};

export type Base = "light" | "dark";
export type Locale = "en" | "zh";

const POLL_MS = 2000;

export function baseOf(appearance: Appearance | null): Base {
  if (appearance?.base === "light" || appearance?.base === "dark") return appearance.base;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function localeOf(appearance: Appearance | null): Locale {
  const tag = String(appearance?.locale ?? navigator.language ?? "").toLowerCase();
  return tag.startsWith("zh") ? "zh" : "en";
}

export function applyBase(base: Base): void {
  document.documentElement.dataset.base = base;
  document.documentElement.style.colorScheme = base;
}

/** 预览字号档位：fontScale → 离散档位（缺字段 / 非法值 → 默认档）。 */
export function typeTierOfAppearance(appearance: Appearance | null): TypeTier {
  return typeTierOf(appearance?.fontScale);
}

/**
 * 持续同步宿主外观。返回取消函数。
 * onChange 只在真的变化时触发，避免每次轮询都重渲染。
 */
export function watchAppearance(
  onChange: (appearance: Appearance, base: Base, locale: Locale) => void,
): () => void {
  let last = "";

  const push = (appearance: Appearance | null) => {
    const base = baseOf(appearance);
    const locale = localeOf(appearance);
    const tier = typeTierOfAppearance(appearance);
    const key = `${base}:${locale}:${tier}`;
    if (key === last) return;
    last = key;
    applyBase(base);
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
    applyTypeTier(tier);
    onChange(appearance ?? {}, base, locale);
  };

  let inFlight = false;
  let disposed = false;
  let version = 0;

  const read = () => {
    if (inFlight || disposed) return;
    inFlight = true;
    const seq = version;
    invoke<Appearance>("app.getAppearance")
      .then((value) => { if (!disposed && seq === version) push(value); })
      .catch(() => { if (!disposed && seq === version) push(null); })
      .finally(() => { inFlight = false; });
  };

  read();
  const unsubscribe = on("appearance:changed", (payload) => {
    if (disposed) return;
    version += 1;
    push(payload as Appearance);
  });
  const timer = window.setInterval(read, POLL_MS);

  return () => {
    disposed = true;
    window.clearInterval(timer);
    unsubscribe();
  };
}

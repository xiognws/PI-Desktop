/**
 * 预览字号档位（Issue #2014）。
 *
 * 宿主的「界面字号」是 `AppSettings.fontScale`（packages/shared/src/font-size.ts：
 * 取值范围 0.8–1.5，预设 0.85 / 1 / 1.15 / 1.25）。docked 工作面板页面读不到宿主的
 * renderer CSS，但宿主**已经**把整页缩放成 `fontScale × windowZoom`
 * （apps/desktop/electron/main/plugin-view-scale.ts）。所以这里绝不能再乘一次
 * fontScale——作者字号再乘一遍就是双重放大。这里只做离散档位：挑一个 px 位移写到
 * documentElement 的 `--fm-type-shift`，样式表里的 `--fm-type-*` 阶梯
 * （styles/index.css 的 `:root`）自己算出各档字号。
 *
 * 默认档位不写内联变量，直接回落到样式表里的 `0px`：宿主还没把 `fontScale` 放进
 * `getAppearance` 时（字段缺失 / 非数字），预览就是原本的字号。
 */

export type TypeTier = "compact" | "default" | "large" | "xl";

/**
 * 整条阶梯的位移变量。样式表里每个 `--fm-type-*` 都是 `calc(作者字号 + 这个位移)`，
 * 所以一次赋值会让预览区所有字号同向移动，档位之间仍是离散的 px 差。
 */
export const TYPE_SHIFT_VARIABLE = "--fm-type-shift";

/** 各档位的位移；`default` 为 null，表示「清掉内联变量、用样式表的 0px」。 */
const TIER_SHIFT: Record<TypeTier, string | null> = {
  compact: "-0.5px",
  default: null,
  large: "1px",
  xl: "2px",
};

/**
 * 宿主 fontScale → 档位。阈值取在宿主预设之间，范围按宿主 0.8–1.5：
 *
 * | fontScale | 档位 | 正文 base / 长文 md |
 * | --- | --- | --- |
 * | < 0.95（含 small 0.85、下限 0.8） | compact | 11.5px / 12.5px |
 * | 0.95 – 1.1（default 1） | default | 12px / 13px |
 * | 1.1 – 1.35（large 1.15、xl 1.25） | large | 13px / 14px |
 * | ≥ 1.35（上限 1.5） | xl | 14px / 15px |
 *
 * 缺字段、非数字、非正值一律按 1 处理。
 */
export function typeTierOf(fontScale: unknown): TypeTier {
  if (typeof fontScale !== "number" || !Number.isFinite(fontScale) || fontScale <= 0) return "default";
  if (fontScale < 0.95) return "compact";
  if (fontScale < 1.1) return "default";
  if (fontScale < 1.35) return "large";
  return "xl";
}

/** 把档位写到 documentElement；默认档位清掉内联变量。 */
export function applyTypeTier(tier: TypeTier, root: HTMLElement = document.documentElement): void {
  const shift = TIER_SHIFT[tier];
  if (shift === null) root.style.removeProperty(TYPE_SHIFT_VARIABLE);
  else root.style.setProperty(TYPE_SHIFT_VARIABLE, shift);
}

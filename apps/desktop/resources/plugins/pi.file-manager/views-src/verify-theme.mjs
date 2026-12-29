#!/usr/bin/env node

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const styles = readFileSync(join(here, "src", "styles", "index.css"), "utf8");
const bundle = readFileSync(join(here, "..", "views", "assets", "index.js"), "utf8");

/**
 * CodeMirror 查找 / 替换面板与它自己的对话框（Mod-Alt-g 的「跳转到行」）共用
 * `.cm-textfield` 与 `.cm-button`。编辑器没有打开 CodeMirror 的 dark 主题，基础主题的
 * `&light` 分支会把这些控件刷成白底 / 浅色渐变，文字却继承 `.cm-panels` 的
 * `var(--fg)`——暗色外观下就是白底白字。以下断言钉住「显式跟随插件调色板」这条契约，
 * 并且同时检查源码与真正发出去的 `views/assets/index.js`：只改 CSS 忘了 `pnpm build`
 * 时，产物里仍然是旧样式，插件照旧白底白字。
 */
const PANEL = ".cm-editor .cm-panel:is(.cm-search, .cm-dialog)";

const panelRules = new Map([
  [`${PANEL} .cm-textfield`, ["background: var(--surface)", "color: var(--fg)", "caret-color: var(--fg)"]],
  [`${PANEL} .cm-textfield::placeholder`, ["color: var(--muted)"]],
  [`${PANEL} .cm-button`, ["background: var(--surface-hover)", "color: var(--fg)"]],
  [`${PANEL} .cm-button:hover:not(:disabled)`, ["background: var(--surface-active)"]],
]);

/** 取出某个选择器的声明块，去掉缩进与换行，避免断言绑死在属性顺序或排版上。 */
function declarations(selector) {
  const start = styles.indexOf(`${selector} {`);
  assert.notEqual(start, -1, `missing theme rule for "${selector}"`);
  const open = styles.indexOf("{", start);
  const close = styles.indexOf("}", open);
  return styles.slice(open + 1, close).replace(/\s+/g, " ").trim();
}

for (const [selector, expected] of panelRules) {
  const body = declarations(selector);
  for (const declaration of expected) {
    assert.ok(
      body.includes(declaration),
      `"${selector}" must declare ${declaration} so the control follows the plugin palette`,
    );
  }
}

// 构建产物是压缩过的：断言前把空白全部去掉，只认可语义等价的样式表。
const minified = bundle.replace(/\s+/g, "");
for (const selector of [".cm-textfield", ".cm-button"]) {
  assert.ok(
    minified.includes(`.cm-panel:is(.cm-search,.cm-dialog)${selector}{`),
    `views/assets/index.js is stale: rebuild it ("pnpm build") so it ships the themed ${selector}`,
  );
}
assert.ok(
  minified.includes("background:var(--surface);color:var(--fg);caret-color:var(--fg)"),
  "views/assets/index.js is stale: the shipped rule must set surface, foreground and caret colour",
);

/**
 * 预览字号阶梯（Issue #2014）。宿主对 docked 插件页已经按 fontScale × windowZoom
 * 整页缩放（apps/desktop/electron/main/plugin-view-scale.ts），所以样式表里只维护
 * 一组 `--fm-type-*` 变量（`:root` 里是 `calc(作者字号 + --fm-type-shift)`），由
 * lib/typeScale.ts 按宿主字号写位移。两条契约：
 *  1) 预览面的字号必须走变量——退回硬编码 px，宿主改字号时这一块就不动了；
 *  2) 源码与 `views/assets/index.js` 都要有新规则——只改源码忘了 `pnpm build`，
 *     产物里还是旧字号。
 */
const pdfStyles = readFileSync(join(here, "src", "styles", "pdf.css"), "utf8");
const previewStyles = `${styles}\n${pdfStyles}`;

/**
 * 取某个选择器对应的全部声明块（展开选择器列表后精确比较），
 * 这样 `body` 不会命中 `html,\nbody {`，单行写的 PDF 规则也能取到。
 */
function ruleBlocks(source, selector) {
  const blocks = [];
  // 注释会粘在下一个选择器前面（还会带花括号），先剔掉再扫描。
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(",").map((part) => part.trim().split(/\s+/).join(" "));
    if (!selectors.includes(selector)) continue;
    blocks.push(match[2].replace(/\s+/g, " ").trim());
  }
  return blocks;
}

// 预览面 → 它该用的阶梯槽位（槽位取值见 styles/index.css 的 `:root`）。
const PREVIEW_SIZE_RULES = [
  ["body", "base"],
  [".md-body", "md"],
  [".cm-editor .cm-scroller", "base"],
  [".dt-table", "sm-plus"],
  [".json-body", "sm-plus"],
  [".diff-hunk", "sm-plus"],
  [".pdf-toolbar", "sm"],
  [".pdf-status", "sm"],
];

for (const [selector, token] of PREVIEW_SIZE_RULES) {
  const blocks = ruleBlocks(previewStyles, selector);
  assert.notEqual(blocks.length, 0, `missing preview font rule for "${selector}"`);
  assert.ok(
    blocks.some((block) => block.includes(`font-size: var(--fm-type-${token})`)),
    `"${selector}" must size its preview text with var(--fm-type-${token}) so it follows the host type scale`,
  );
}

for (const declaration of [
  "--fm-type-shift: 0px;",
  "--fm-type-base: calc(12px + var(--fm-type-shift));",
  "--fm-type-md: calc(13px + var(--fm-type-shift));",
  "--fm-type-xl: calc(18px + var(--fm-type-shift));",
]) {
  assert.ok(styles.includes(declaration), `":root" must declare ${declaration} as the preview type ramp`);
}

/** 只放行装饰性字形：PDF 加载占位的「…」不随正文字号走。 */
const DECORATIVE_PX = new Set(["24"]);
for (const [name, source] of [
  ["index.css", styles],
  ["pdf.css", pdfStyles],
]) {
  for (const match of source.matchAll(/font-size:\s*([\d.]+)px/g)) {
    assert.ok(
      DECORATIVE_PX.has(match[1]),
      `${name} still hard-codes a preview font-size of ${match[1]}px; use a --fm-type-* variable`,
    );
  }
}

assert.match(
  bundle,
  /--fm-type-shift:\s*0px/,
  'views/assets/index.js is stale: rebuild it ("pnpm build") so it ships the --fm-type-* ramp',
);
for (const token of ["base", "md"]) {
  assert.ok(
    minified.includes(`font-size:var(--fm-type-${token})`),
    `views/assets/index.js is stale: rebuild it ("pnpm build") so shipped preview text uses var(--fm-type-${token})`,
  );
}

console.log("theme checks passed (source + views/assets/index.js), preview type ramp included");

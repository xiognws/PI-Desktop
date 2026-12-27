// WCAG contrast of the AutoTest workbench tokens, straight from style.css.
//
//   node scripts/autotest-ui-contrast.mjs
//
// The ergonomics review (§4.2) measured these with a throwaway script that
// lived in the scratch dir and was pruned; the acceptance checklist then had a
// step nobody could run. This file replaces it: it reads the `:root` (light)
// and `.dark` blocks of services/autotest/ui/src/style.css, pairs the tokens the
// way the components actually combine them, and fails when a pair drops below
// its WCAG 2.2 threshold (4.5:1 for text, 3:1 for control borders and the 3px
// state bars). Decorative separators (`--line`, `--line-soft`) are reported as
// exempt, not as failures - WCAG 1.4.11 does not cover them, but control
// outlines do.

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CSS = join(REPO, 'services', 'autotest', 'ui', 'src', 'style.css')

/** Pull the `--name: #rrggbb;` declarations out of one selector block. */
function blockOf(css, selector) {
  const match = css.match(selector)
  if (!match) throw new Error(`selector ${selector} not found in style.css`)
  const open = css.indexOf('{', match.index)
  let depth = 1
  let i = open + 1
  while (i < css.length && depth > 0) {
    if (css[i] === '{') depth += 1
    else if (css[i] === '}') depth -= 1
    i += 1
  }
  const body = css.slice(open + 1, i - 1)
  const tokens = {}
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,8})\s*;/g)) {
    tokens[match[1]] = match[2].toLowerCase()
  }
  return tokens
}

export function readTokens(path = CSS) {
  const css = readFileSync(path, 'utf8')
  return { light: blockOf(css, /^:root\s*\{/m), dark: blockOf(css, /^\.dark\s*\{/m) }
}

function channel(value) {
  const c = value / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

export function luminance(hex) {
  const value = hex.replace('#', '')
  const full = value.length === 3 ? [...value].map((ch) => ch + ch).join('') : value
  const r = channel(parseInt(full.slice(0, 2), 16))
  const g = channel(parseInt(full.slice(2, 4), 16))
  const b = channel(parseInt(full.slice(4, 6), 16))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function ratio(a, b) {
  const la = luminance(a)
  const lb = luminance(b)
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la]
  return (hi + 0.05) / (lo + 0.05)
}

/** `fg` = token name, or a literal hex (`white` is a literal). */
const TEXT = 4.5
const CONTROL = 3
const WHITE = '#ffffff'

/** Every combination the components actually paint, with the bar it must clear. */
export const PAIRS = [
  // body and secondary text on their own surfaces
  { fg: '--fg', bg: '--surface', min: TEXT, note: '正文 on surface' },
  { fg: '--fg', bg: '--surface-2', min: TEXT, note: '正文 on surface-2' },
  { fg: '--fg', bg: '--surface-3', min: TEXT, note: '正文 on surface-3' },
  { fg: '--fg-2', bg: '--surface', min: TEXT, note: '次要正文 on surface' },
  { fg: '--fg-3', bg: '--surface', min: TEXT, note: '三级正文 on surface' },
  { fg: '--muted', bg: '--surface', min: TEXT, note: '弱化文字 on surface' },
  { fg: '--muted', bg: '--surface-2', min: TEXT, note: '弱化文字 on surface-2' },
  { fg: '--muted-2', bg: '--surface', min: TEXT, note: '元数据 on surface' },
  { fg: '--muted-2', bg: '--surface-2', min: TEXT, note: '元数据 on surface-2' },
  // accent / status as text, and on their soft backgrounds (toast, batch bar, badges)
  { fg: '--accent', bg: '--surface', min: TEXT, note: '链接/强调色文字 on surface' },
  { fg: '--accent', bg: '--surface-2', min: TEXT, note: '强调色文字 on surface-2' },
  { fg: '--accent', bg: '--accent-soft', min: TEXT, note: '批量条计数 on accent-soft' },
  { fg: '--success', bg: '--surface', min: TEXT, note: '成功色文字 on surface' },
  { fg: '--success', bg: '--success-soft', min: TEXT, note: '成功徽标 on success-soft' },
  { fg: '--danger', bg: '--surface', min: TEXT, note: '危险色文字 on surface' },
  { fg: '--danger', bg: '--danger-soft', min: TEXT, note: '危险徽标 on danger-soft' },
  { fg: '--warn', bg: '--surface', min: TEXT, note: '警示色文字 on surface' },
  { fg: '--warn', bg: '--warn-soft', min: TEXT, note: '警示文字 on warn-soft' },
  // primary button: white label on the solid accent
  { fg: WHITE, bg: '--accent-solid', min: TEXT, note: '主按钮白字 on accent-solid' },
  // control outlines and the 3px state bar (non-text contrast)
  { fg: '--line-strong', bg: '--surface', min: CONTROL, note: '控件边框 on surface' },
  { fg: '--line-strong', bg: '--surface-2', min: CONTROL, note: '控件边框 on surface-2' },
  { fg: '--line-strong', bg: '--surface-3', min: CONTROL, note: '控件边框 on surface-3' },
  { fg: '--accent-solid', bg: '--surface', min: CONTROL, note: '强调色状态条 on surface' },
  { fg: '--success', bg: '--surface', min: CONTROL, note: '通过状态条 on surface' },
  { fg: '--warn', bg: '--surface', min: CONTROL, note: '警示状态条 on surface' },
  { fg: '--danger', bg: '--surface', min: CONTROL, note: '失败状态条 on surface' },
  // focus ring on the page background
  { fg: '--accent', bg: '--surface-2', min: CONTROL, note: '焦点环 on surface-2' },
]

/** Decorative separators: 1.4.11 does not require a ratio for them. */
export const EXEMPT = [
  { fg: '--line', bg: '--surface', note: '分隔线（装饰）' },
  { fg: '--line-soft', bg: '--surface', note: '行分隔线（装饰）' },
]

function resolveColor(tokens, name) {
  if (name.startsWith('#')) return name
  const value = tokens[name]
  if (!value) throw new Error(`token ${name} missing from style.css`)
  return value
}

export function check(path = CSS) {
  const tokens = readTokens(path)
  const rows = []
  for (const theme of ['light', 'dark']) {
    for (const pair of PAIRS) {
      const fg = resolveColor(tokens[theme], pair.fg)
      const bg = resolveColor(tokens[theme], pair.bg)
      const value = ratio(fg, bg)
      rows.push({
        theme,
        note: pair.note,
        fg: `${pair.fg} ${fg}`,
        bg: `${pair.bg} ${bg}`,
        ratio: Math.round(value * 100) / 100,
        min: pair.min,
        ok: value >= pair.min,
      })
    }
  }
  const exempt = []
  for (const theme of ['light', 'dark']) {
    for (const pair of EXEMPT) {
      const value = ratio(resolveColor(tokens[theme], pair.fg), resolveColor(tokens[theme], pair.bg))
      exempt.push({ theme, note: pair.note, ratio: Math.round(value * 100) / 100 })
    }
  }
  return { rows, exempt, failures: rows.filter((row) => !row.ok) }
}

function main() {
  const { rows, exempt, failures } = check()
  for (const theme of ['light', 'dark']) {
    console.log(`\n== ${theme} ==`)
    for (const row of rows.filter((item) => item.theme === theme)) {
      console.log(
        `${row.ok ? 'OK  ' : 'FAIL'} ${String(row.ratio).padStart(6)}:1 (>=${row.min})  ${row.note}  [${row.fg} on ${row.bg}]`,
      )
    }
  }
  console.log('\n豁免（装饰性分隔线）:')
  for (const item of exempt) console.log(`  --  [${item.theme}] ${item.ratio}:1  ${item.note}`)
  if (failures.length) {
    console.error(`\nCONTRAST FAILED: ${failures.length} pair(s) below WCAG AA`)
    process.exit(1)
  }
  console.log(`\nCONTRAST OK (${rows.length} pairs)`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()

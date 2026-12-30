/**
 * One status vocabulary for the workbench (ergonomics review #10).
 *
 * Every status label and tone lives in `lib/status.ts`: same state, same word,
 * same colour, everywhere. Pages used to keep their own `STATUS_LABELS` /
 * `RUN_LABEL` maps - `waiting_human` was 待审批 in one page and 待人工确认 in
 * another, and a state nobody mapped leaked its raw enum onto the screen.
 *
 * The browser walkthrough proves the badges render with an icon and a label;
 * this test proves no page starts its own dialect again.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const uiRoot = join(root, "services", "autotest", "ui", "src");
const statusModule = readFileSync(join(uiRoot, "lib", "status.ts"), "utf8");

const TABLES = [
  "RUN_STATUS",
  "RUN_STEP_STATUS",
  "RUN_RESULT",
  "EXECUTION_STATUS",
  "CASE_STATUS",
  "REVIEW_STATUS",
  "BUG_STATUS",
  "BUG_SEVERITY",
  "SCRIPT_STATE",
  "PLAN_STATUS",
  "FAILURE_VERDICT",
];
const TONES = new Set(["neutral", "accent", "success", "warn", "danger"]);

function vueFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...vueFiles(full));
    else if (full.endsWith(".vue")) out.push(full);
  }
  return out;
}

test("lib/status.ts carries every status table", () => {
  for (const name of TABLES) {
    assert.match(statusModule, new RegExp(`export const ${name}: Record<string, StatusStyle>`), `${name} missing`);
  }
});

test("every status entry has a Chinese label and a known tone", () => {
  const entries = [...statusModule.matchAll(/\{\s*label:\s*'([^']*)',\s*tone:\s*'([a-z]+)'\s*\}/g)];
  assert.ok(entries.length >= 40, `expected the tables to be populated, found ${entries.length} entries`);
  for (const [, label, tone] of entries) {
    // `styleOf` 的空值兜底就是 '—'，不算一个状态词
    if (label !== '—') assert.ok(/[\u4e00-\u9fff]/.test(label), `label is not Chinese: '${label}'`);
    assert.ok(TONES.has(tone), `unknown tone '${tone}' on '${label}'`);
  }
  const usedTones = new Set(entries.map(([, , tone]) => tone));
  for (const tone of TONES) assert.ok(usedTones.has(tone), `tone '${tone}' is never used`);
});

test("no view keeps its own status label or tone table", () => {
  const localMaps = [
    /const\s+STATUS_LABELS\b/,
    /const\s+STEP_LABELS\b/,
    /const\s+RUN_LABEL\b/,
    /const\s+SEVERITY_LABEL\b/,
    /const\s+reviewStatusMap\b/,
  ];
  const offenders = [];
  for (const file of vueFiles(uiRoot)) {
    const text = readFileSync(file, "utf8");
    for (const pattern of localMaps) {
      if (pattern.test(text)) offenders.push(`${relative(uiRoot, file).replace(/\\/g, "/")} :: ${pattern}`);
    }
  }
  assert.deepEqual(offenders, [], "view-local status vocabulary");
});

test("a Badge bound to a raw status reads its words from lib/status", () => {
  const offenders = [];
  for (const file of vueFiles(uiRoot)) {
    const text = readFileSync(file, "utf8");
    if (!/<Badge/.test(text)) continue;
    const bindings = [...text.matchAll(/<Badge[\s\S]{0,200}?:tone="([^"]*)"/g)].map((match) => match[1]);
    const readsStatus = bindings.some((expr) => /\.(status|severity|assertion_state|verdict)\b/.test(expr));
    if (!readsStatus) continue;
    if (/@\/lib\/status|\.\.\/lib\/status/.test(text)) continue;
    offenders.push(relative(uiRoot, file).replace(/\\/g, "/"));
  }
  assert.deepEqual(offenders, [], "badges bound to a status without the shared vocabulary");
});

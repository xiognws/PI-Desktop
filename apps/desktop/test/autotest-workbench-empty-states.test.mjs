/**
 * Workbench empty states must offer a next step (ergonomics review #14).
 *
 * Every `<EmptyState>` in the Vue workbench has to say why it is empty (a
 * `hint`) and, where a next step exists, render an `#action` slot: a button or
 * link that actually goes somewhere. The few panels that are reports rather
 * than entry points are listed below with the reason.
 *
 * Source contract: the browser walkthrough proves the actions work; this test
 * proves no page quietly drops back to a hint-only dead end.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const uiRoot = join(root, "services", "autotest", "ui", "src");

/** Panels that report state instead of inviting an action. */
const ALLOWED_WITHOUT_ACTION = [
  { file: "views/Overview.vue", title: "没有未关闭的缺陷", why: "报告型面板：失败会自动汇总进来" },
  { file: "views/Plans.vue", title: "没有 flaky 用例", why: "报告型面板：翻来覆去才会出现在这里" },
];

function vueFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...vueFiles(full));
    else if (full.endsWith(".vue")) out.push(full);
  }
  return out;
}

/** Every `<EmptyState …>` block with its props and whether it has an action slot. */
function emptyStates() {
  const found = [];
  for (const file of vueFiles(uiRoot)) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      if (!line.includes("<EmptyState")) return;
      const block = [];
      for (let i = index; i < lines.length && block.length < 40; i += 1) {
        block.push(lines[i]);
        const ends = lines[i].includes("/>") || lines[i].includes("</EmptyState>");
        if (ends && i > index) break;
        if (ends) break;
      }
      const joined = block.join("\n");
      const prop = (name) => {
        const match = joined.match(new RegExp(`:?${name}="([^"]*)"`));
        return match ? match[1] : "";
      };
      found.push({
        file: relative(uiRoot, file).replace(/\\/g, "/"),
        line: index + 1,
        title: prop("title"),
        hint: prop("hint"),
        action: /#action|name="action"|v-slot:action/.test(joined),
      });
    });
  }
  return found;
}

function isAllowed(entry) {
  return ALLOWED_WITHOUT_ACTION.some(
    (rule) => rule.file === entry.file && entry.title.includes(rule.title),
  );
}

test("every EmptyState explains why it is empty", () => {
  const missingHint = emptyStates().filter((entry) => !entry.hint);
  assert.deepEqual(
    missingHint.map((entry) => `${entry.file}:${entry.line}`),
    [],
    "empty states without a hint",
  );
});

test("every EmptyState offers a next step unless it is a report panel", () => {
  const offenders = emptyStates()
    .filter((entry) => !entry.action && !isAllowed(entry))
    .map((entry) => `${entry.file}:${entry.line} (${entry.title})`);
  assert.deepEqual(offenders, [], "hint-only empty states that should have an action");
});

test("the allowlist only names panels that still exist", () => {
  const panels = emptyStates();
  for (const rule of ALLOWED_WITHOUT_ACTION) {
    const hit = panels.find((entry) => entry.file === rule.file && entry.title.includes(rule.title));
    assert.ok(hit, `allowlist entry is stale: ${rule.file} / ${rule.title}`);
    assert.ok(!hit.action, `${rule.file} / ${rule.title} now has an action — drop it from the allowlist`);
  }
});

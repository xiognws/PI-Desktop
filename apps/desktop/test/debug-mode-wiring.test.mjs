/**
 * G15 (ADR 0424) — Debug mode is an order of work.
 *
 * The mode is a document, not a code path, so the risk is not a crash: it is that
 * the document and the code that reads it drift apart — a stage whose gate points
 * at an artifact nobody writes, a mode id the plugin bridge treats as read-only,
 * a locale that renders the raw key. Each of those is asserted here.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [sources, prompts, common, registry, commands, host, settings, en, zhCn] =
  await Promise.all([
    read("../../../packages/agent-runtime/src/mode-definitions.ts"),
    read("../../../packages/agent-runtime/src/mode-prompts.ts"),
    read("../../../packages/shared/src/types/common.ts"),
    read("../electron/main/builtin-commands.ts"),
    read("../src/lib/commands.ts"),
    read("../electron/main/runtime/host.ts"),
    read("../src/features/settings/pages/AgentBehaviorSettings.tsx"),
    read("../../../packages/i18n/src/locales/en/index.ts"),
    read("../../../packages/i18n/src/locales/zh-CN/index.ts"),
  ]);

/** The `debug:` entry of BUILTIN_MODE_SOURCES, up to the next builtin. */
function debugDocument(source) {
  const start = source.indexOf("  debug: `---");
  assert.ok(start > 0, "the debug builtin is declared");
  return source.slice(start, source.indexOf("};", start));
}

test("the builtin document declares three stages, each gated on its own artifact", () => {
  const doc = debugDocument(sources);
  assert.match(doc, /name: debug/);
  assert.match(doc, /permission: agent/);
  assert.match(doc, /path: "\.pi\/debug\/\{\{run\.id\}\}-repro\.md"/);
  assert.match(doc, /path: "\.pi\/debug\/\{\{run\.id\}\}-cause\.md"/);
  assert.match(doc, /path: "\.pi\/debug\/\{\{run\.id\}\}-cleanup\.md"/);
  // Stage order is the workflow, and each gate names the artifact that stage
  // produces: a gate pointing at an earlier artifact would let `repair` start
  // without a cause.
  const stages = [...doc.slice(doc.indexOf("stages:")).matchAll(/^  (investigate|repair|cleanup):$/gm)].map((m) => m[1]);
  assert.deepEqual(stages, ["investigate", "repair", "cleanup"]);
  const gates = [...doc.matchAll(/- require: artifact:(\w+)/g)].map((m) => m[1]);
  assert.deepEqual(gates, ["repro", "cause", "cleanup"]);
});

test("the cleanup artifact has to account for what was instrumented", () => {
  const doc = debugDocument(sources);
  assert.match(
    doc,
    /requiredHeadings: \[Instrumentation added, Instrumentation removed, Verification\]/,
  );
  // Present headings were not enough: a run could write the heading and nothing
  // under it. These two sections must hold text for the gate to pass.
  assert.match(doc, /nonEmptyHeadings: \[Instrumentation removed, Verification\]/);
  // And a marker search: the workspace itself is checked, so a record that claims
  // a removal that did not happen fails the gate.
  assert.match(doc, /cleanOf: \[PI_DEBUG\]/);
  assert.match(prompts, /Mark every temporary instrumentation point with the exact text `PI_DEBUG`/);
  assert.match(prompts, /The gate also searches the workspace for `PI_DEBUG`/);
});

test("the prompts say what the stages enforce", () => {
  // The reproduction prompt must forbid fixing in stage one, and the cleanup
  // prompt must treat a leftover entry as unfinished work.
  assert.match(prompts, /Do not fix anything in this stage\./);
  assert.match(prompts, /If an entry in `# Instrumentation added` is still present, it is not done: remove it now\./);
  assert.match(prompts, /A hypothesis you could not confirm is not a root cause/);
  // And the mode prompt keeps the whole discipline in one place.
  assert.match(prompts, /case "debug":\n      return DEBUG_MODE_SYSTEM_PROMPT;/);
  assert.match(prompts, /Never leave temporary instrumentation behind/);
});

test("the mode id is builtin, so it is reserved and normalized", () => {
  assert.match(common, /export type BuiltinMode = "plan" \| "goal" \| "agent" \| "debug";/);
  assert.match(common, /if \(value === "debug"\) return "debug";/);
});

test("the command switches the session to debug", () => {
  assert.match(
    registry,
    /\{ id: "builtin\.mode\.debug", title: "Switch to Debug mode", category: "Session", keywords: \[[^\]]+\], source: "builtin", slash: "debug-mode" \}/,
  );
  assert.match(commands, /case "builtin\.mode\.debug": \{/);
  // The id is the mode: no second mapping table to fall out of step.
  assert.match(commands, /const mode: Mode = commandId\.slice\("builtin\.mode\."\.length\);/);
});

test("debug is not mistaken for a read-only mode by the plugin bridge", () => {
  // Debug runs at agent permission; the bridge maps unknown ids to "plan", so
  // omitting debug here would silently withhold plugin tools from it.
  assert.match(host, /normalizedMode === "debug"/);
  assert.match(host, /session\?\.mode === "debug"/);
});

test("a debug session can be the default, and the label is translated", () => {
  assert.match(settings, /\{ value: "debug", label: t\("settings\.modeDebug"\) \}/);
  assert.match(en, /modeDebug: "Debug",/);
  assert.match(zhCn, /modeDebug: "调试",/);
});

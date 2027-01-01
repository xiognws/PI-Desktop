/**
 * 「加入上下文」这条窄通道的契约测试。
 *
 * 三个可判定点：入参校验（纯函数）、工作台窗口的选项里带上了最小 preload、
 * 协议里的两个通道都在白名单内（少了任何一个，preload 的 invoke 会当场抛）。
 * 真正的跨窗口插入要跑 Electron，由用户重启应用时人工验证。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));

const { MAX_CONTEXT_CHARS, normalizeContextText } = await import("../../electron/autotest/context.ts");
const { autotestWindowOptions } = await import("../../electron/autotest/window.ts");
const { IPC, IPC_WHITELIST } = await import("@pi-desktop/shared/protocol");

test("context text is trimmed, bounded and type-checked", () => {
  assert.deepEqual(normalizeContextText("  诊断要点  "), { ok: true, text: "诊断要点" });
  assert.equal(normalizeContextText("   ").error, "EMPTY");
  assert.equal(normalizeContextText("").error, "EMPTY");
  assert.equal(normalizeContextText(42).error, "NOT_TEXT");
  assert.equal(normalizeContextText(null).error, "NOT_TEXT");
  assert.equal(normalizeContextText({ text: "x" }).error, "NOT_TEXT");

  const exact = "a".repeat(MAX_CONTEXT_CHARS);
  assert.equal(normalizeContextText(exact).ok, true);
  assert.equal(normalizeContextText(`${exact}a`).error, "TOO_LONG");
});

test("the workbench window carries the minimal preload", () => {
  const withPreload = autotestWindowOptions("测试工作台", "/res/autotest.cjs");
  assert.equal(withPreload.webPreferences.preload, "/res/autotest.cjs");
  // 安全开关不因为加了 preload 而放松
  assert.equal(withPreload.webPreferences.contextIsolation, true);
  assert.equal(withPreload.webPreferences.nodeIntegration, false);
  assert.equal(withPreload.webPreferences.sandbox, true);

  const without = autotestWindowOptions("测试工作台");
  assert.equal("preload" in without.webPreferences, false);
});

test("both channels are on the preload whitelist", () => {
  assert.ok(IPC_WHITELIST.has(IPC.invoke.autotestInsertContext));
  assert.ok(IPC_WHITELIST.has(IPC.event.autotestContextInsert));
});

test("the workbench preload exposes only insertContext, the keep-listed read/write bridges and the knowledge exit", () => {
  const source = readFileSync(join(here, "..", "preload", "autotest.ts"), "utf8");
  assert.match(source, /contextBridge\.exposeInMainWorld\("autotestHost"/);
  assert.match(source, /insertContext/);
  // ADR 0413 step B: the page's read bridge rides the same `autotestCall`
  // channel the native pages use, so main's keep-list is the whole surface.
  // `hostCall` wraps the single `ipcRenderer.invoke(channel, ...)` the
  // preload is allowed to make.
  assert.match(source, /read:\s*\(method: string/);
  assert.match(source, /hostCall<unknown>\(CHANNELS\.call/);
  assert.match(source, /ipcRenderer\.invoke\(channel, \{ method, params \}\)/);
  assert.ok(IPC_WHITELIST.has(IPC.invoke.autotestCall));
  // ADR 0413 step D: the write bridge rides the same channel; main decides on a
  // separate write keep-list, so this exit adds no capability by itself.
  assert.match(source, /write:\s*\(method: string/);
  // The knowledge bridge is not part of this build: the knowledge surface
  // ships with its own milestone, so the page must not be able to reach it.
  assert.doesNotMatch(source, /knowledgeCall/);
  // 通用 invoke 会把整条白名单交出去，这里不能有
  assert.doesNotMatch(source, /exposeInMainWorld\("nuboDesktop"/);
  assert.doesNotMatch(source, /exposeInMainWorld\("ipcRenderer"/);
});

// A sandboxed preload cannot require an arbitrary file, so the workbench
// preload spells its two channels as literals instead of importing
// `@pi-desktop/shared/protocol`. Importing it would emit a shared chunk and
// break every preload in the build, not just this one.
test("the workbench preload channel literals match the protocol", () => {
  const source = readFileSync(join(here, "..", "preload", "autotest.ts"), "utf8");

  assert.doesNotMatch(source, /from "@pi-desktop\/shared/);
  assert.match(source, new RegExp(`"${IPC.invoke.autotestInsertContext}"`));
  assert.match(source, new RegExp(`"${IPC.invoke.autotestCall}"`));
});

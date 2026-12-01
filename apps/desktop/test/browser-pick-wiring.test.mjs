/**
 * G14 (ADR 0423) — the pick travels the whole way, and only over the seams it should.
 *
 * The picker is a chain of five hops: command → IPC → pane injection → console
 * channel → composer context. Each hop is cheap to break in a way type checking
 * will not notice (a listener never removed, a pick that writes the transcript, a
 * preload that runs in every page), so each is asserted here.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [protocol, view, host, ipc, pluginServices, api, commands, shellRuntime, registry] =
  await Promise.all([
    read("../../../packages/shared/src/protocol.ts"),
    read("../electron/main/browser-view.ts"),
    read("../electron/main/browser-host.ts"),
    read("../electron/main/ipc/workspace-ipc.ts"),
    read("../electron/main/services/plugin-services.ts"),
    read("../src/lib/api.ts"),
    read("../src/lib/commands.ts"),
    read("../src/features/app/useAppShellRuntime.tsx"),
    read("../electron/main/builtin-commands.ts"),
  ]);

test("the pick has its own invoke channel and its own event", () => {
  assert.match(protocol, /browserPick: "pi-desktop\/browser\/pick"/);
  assert.match(protocol, /browserPicked: "pi-desktop\/browser\/event\/picked"/);
});

test("the pane injects while armed and removes the listener afterwards", () => {
  // The listener is attached before the injection, so a fast click cannot fall
  // between the two, and it is removed on the first pick: one pick per arming.
  assert.match(view, /async startPicker\(onPick: \(message: string\) => void\)/);
  assert.match(view, /wc\.on\("console-message", this\.pickerListener\)/);
  assert.match(view, /if \(!message\.startsWith\(PICK_PREFIX\)\) return;/);
  assert.match(view, /this\.stopPickerListener\(\);\s*\};/);
  assert.match(view, /executeJavaScript\(PICKER_SCRIPT, true\)/);
  assert.match(view, /executeJavaScript\(PICKER_STOP_SCRIPT, true\)/);
  // Nothing may run in the page before the user asks to pick.
  assert.doesNotMatch(view, /setInterval|preload/i);
});

test("the host parses the console line and relays an annotation or a cancel", () => {
  assert.match(host, /import \{ parsePick, type Annotation \} from "\.\/browser-picker\.ts";/);
  assert.match(host, /async pick\(\n    action: "start" \| "stop",/);
  assert.match(host, /const parsed = parsePick\(message\);/);
  assert.match(host, /if \(!parsed\) return;/);
  assert.match(host, /this\.deps\.onPicked\?\.\(\{ kind: "pick", annotation: parsed\.annotation, \.\.\.context \}\)/);
  // Disarming is a cancel, so the renderer can leave the mode.
  assert.match(host, /this\.deps\.onPicked\?\.\(\{ kind: "cancel", \.\.\.context \}\)/);
});

test("the IPC handler arms and the relay reaches the renderer", () => {
  assert.match(ipc, /IPC\.invoke\.browserPick/);
  assert.match(ipc, /input\.action === "stop" \? "stop" : "start"/);
  assert.match(pluginServices, /onPicked: \(event\) => sendToRenderer\(IPC\.event\.browserPicked, event\)/);
});

test("the renderer arms the picker and hands the annotation to the composer", () => {
  assert.match(api, /browserPick: \(input: \{ action: "start" \| "stop"/);
  assert.match(api, /onBrowserPicked: \(/);
  assert.match(commands, /case "builtin\.browser\.pick":/);
  assert.match(commands, /await api\.browserPick\(\{ action: "start" \}\)/);
  // The pick becomes composer context; it never sends a turn or writes the
  // transcript by itself.
  assert.match(shellRuntime, /api\.onBrowserPicked\(\(event\) => \{/);
  assert.match(shellRuntime, /composerDraftBridge\.insertText\(annotationPrompt\(/);
  assert.doesNotMatch(shellRuntime, /onBrowserPicked[\s\S]{0,400}api\.prompt\(/);
});

test("picking is reachable from the command palette", () => {
  assert.match(
    registry,
    /\{ id: "builtin\.browser\.pick", title: "Point at an element in the browser", category: "Browser", keywords: \[[^\]]+\], source: "builtin", slash: "pick" \}/,
  );
});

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

const [
  protocol,
  view,
  host,
  ipc,
  pluginServices,
  api,
  commands,
  shellRuntime,
  registry,
  strip,
  composerInput,
  composer,
  en,
] = await Promise.all([
  read("../../../packages/shared/src/protocol.ts"),
  read("../electron/main/browser-view.ts"),
  read("../electron/main/browser-host.ts"),
  read("../electron/main/ipc/workspace-ipc.ts"),
  read("../electron/main/services/plugin-services.ts"),
  read("../src/lib/api.ts"),
  read("../src/lib/commands.ts"),
  read("../src/features/app/useAppShellRuntime.tsx"),
  read("../electron/main/builtin-commands.ts"),
  read("../src/features/chat/composer/ElementAnnotationStrip.tsx"),
  read("../src/features/chat/composer/ComposerInput.tsx"),
  read("../src/components/Composer.tsx"),
  read("../../../packages/i18n/src/locales/en/index.ts"),
]);

test("the pick has its own invoke channel and its own event", () => {
  assert.match(protocol, /browserPick: "pi-desktop\/browser\/pick"/);
  assert.match(protocol, /browserPicked: "pi-desktop\/browser\/event\/picked"/);
});

test("the pane injects while armed and keeps listening for later picks", () => {
  // The listener is attached before the injection, so a fast click cannot fall
  // between the two, and it stays attached after a pick: several elements belong
  // to one instruction. Disarming is what removes it.
  assert.match(view, /async startPicker\(onPick: \(message: string\) => void\)/);
  assert.match(view, /wc\.on\("console-message", this\.pickerListener\)/);
  assert.match(view, /if \(!message\.startsWith\(PICK_PREFIX\)\) return;/);
  assert.match(view, /executeJavaScript\(PICKER_SCRIPT, true\)/);
  assert.match(view, /executeJavaScript\(PICKER_STOP_SCRIPT, true\)/);
  // The one place that unhooks is the disarm path.
  assert.match(view, /private stopPickerListener\(\): void \{[\s\S]{0,220}wc\.off\("console-message", this\.pickerListener\)/);
  // Nothing may run in the page before the user asks to pick.
  assert.doesNotMatch(view, /setInterval|preload/i);
});

test("arming is a toggle owned by the host", () => {
  // The renderer keeps no picking state, so the host has to answer "is it on?".
  assert.match(host, /private readonly pickingPages = new Set<string>\(\);/);
  assert.match(host, /action === "stop" \|\| this\.pickingPages\.has\(key\)/);
  assert.match(host, /if \(armed\) this\.pickingPages\.add\(key\);/);
  // Escape in the page disarms too, so the state cannot go stale.
  assert.match(host, /if \(parsed\.kind === "cancel"\) \{\s*void stop\(\);/);
});

test("each pick appends to the draft instead of replacing it", () => {
  // Two elements in one message is the common case; the user's own words stay on
  // top and their caret is not moved to the end.
  assert.match(shellRuntime, /appendAnnotationBlock\(composerDraftBridge\.currentText\(\), annotation\)/);
  assert.match(shellRuntime, /const addition = next\.slice\(composerDraftBridge\.currentText\(\)\.length\);/);
  assert.match(shellRuntime, /if \(addition\) composerDraftBridge\.insertText\(addition\);/);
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
  assert.match(shellRuntime, /composerDraftBridge\.insertText\(addition\)/);
  assert.doesNotMatch(shellRuntime, /onBrowserPicked[\s\S]{0,600}api\.prompt\(/);
});

test("picking is reachable from the command palette", () => {
  assert.match(
    registry,
    /\{ id: "builtin\.browser\.pick", title: "Point at an element in the browser", category: "Browser", keywords: \[[^\]]+\], source: "builtin", slash: "pick" \}/,
  );
});

test("a session keeps the element and offers it back", () => {
  // Recorded when it is picked, so a later message can carry it again.
  assert.match(shellRuntime, /useElementAnnotations\.getState\(\)\.record\(sessionId, annotation\)/);
  assert.match(shellRuntime, /const sessionId = useAppStore\.getState\(\)\.activeSessionId;/);

  // The strip lists what the session kept; clicking one puts its block back.
  assert.match(strip, /elementsForSession\(state, sessionId\)/);
  assert.match(strip, /composerDraftBridge\.insertText\(annotationPrompt\(annotation\)\)/);
  assert.match(strip, /forget\(sessionId, annotation as Annotation\)/);
  assert.match(strip, /clear\(sessionId\)/);

  // It sits with the other above-input context, and knows the session it describes.
  assert.match(composerInput, /<ElementAnnotationStrip sessionId=\{sessionId\} \/>/);
  assert.match(composer, /<ComposerInput\s+imagePreview=\{draft\.imagePreview\}\s+sessionId=\{activeSessionId \?\? undefined\}/);

  // Every label goes through i18n.
  for (const key of ["title", "forget", "clear"]) {
    assert.ok(en.includes(`        ${key}:`), `${key} label is translated`);
  }
});

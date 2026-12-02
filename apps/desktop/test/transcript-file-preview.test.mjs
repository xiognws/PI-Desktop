import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [card, contract, hook, markdown, shared, chatTranscript, styles, toolDetails] =
  await Promise.all([
    read("../src/features/chat/transcript/TranscriptFilePreview.tsx"),
    read("../src/lib/transcript-file-preview.ts"),
    read("../src/hooks/use-preview-target.ts"),
    read("../src/components/Markdown.tsx"),
    read("../src/features/chat/transcript/shared.tsx"),
    read("../src/features/chat/transcript/ChatTranscript.tsx"),
    read("../src/styles/chat-links.css"),
    read("../src/components/ToolDetails.tsx"),
  ]);

test("a transcript file reference opens an in-place card instead of the side panel", () => {
  // The contract is a context so the shared opener can consult it without
  // importing the renderer, and rows outside a transcript read an inert value.
  assert.match(contract, /export const TranscriptPreviewContext =/);
  assert.match(contract, /available: false/);
  assert.match(contract, /anchor: HTMLElement \| null/);
  // The provider wraps the transcript body, so every row below it can open it.
  assert.match(chatTranscript, /TranscriptPreviewProvider/);
  assert.match(chatTranscript, /import \{ TranscriptPreviewProvider \}/);
  // The opener takes the in-place branch before any side-panel destination.
  const openFn = hook.slice(hook.indexOf("export function useOpenChatFileRef"));
  const inPlaceIndex = openFn.indexOf("preview.available");
  const fileManagerIndex = openFn.indexOf("ensureFileManagerView(workspacePath)");
  const openFilePathIndex = openFn.indexOf("openFile(resolved.path, mimeType, { line, column })");
  assert.ok(inPlaceIndex > 0, "opener must consult the transcript preview host");
  assert.ok(
    inPlaceIndex < fileManagerIndex && inPlaceIndex < openFilePathIndex,
    "the in-place branch must win before a side-panel destination is chosen",
  );
  assert.match(openFn, /preview\.open\(\{/);
  // A destination, a directory, a page, or a line reference is not a plain
  // peek: those still take their existing flow.
  assert.match(openFn, /!destination/);
  assert.match(openFn, /resolved\.target !== "directory"/);
  assert.match(openFn, /!isHtmlFilePath\(resolved\.absolutePath\)/);
  assert.match(hook, /const anchor = options\?\.anchor \?\? null/);
});

test("the card reads through the same host call the side panel uses", () => {
  // Reuse the file view's read + highlight path so a file reads the same.
  assert.match(card, /api\s*\.\s*fsRead\(request\.path, request\.mimeType/);
  assert.match(card, /HighlightedCodeText/);
  assert.match(card, /data-line="\$\{request\.line\}"/);
  // A positioned reference scrolls its line into view once content lands.
  assert.match(card, /querySelector\(`\[data-line="\$\{request\.line\}"\]`\)/);
  // The panel handoff is explicit, so the card's own "open in panel" button
  // does not re-enter the in-place branch and reopen itself.
  assert.match(card, /destination: "panel"/);
  // Old conversations need no migration: the card renders the stored text
  // through the same markdown and code components, so a historical and a new
  // row look identical.
  assert.match(card, /<Markdown[\s\S]*?baseDir=\{fileDirOf\(request\.path\)\}/);
});

test("the card is anchored, dismissible, and returns focus to its reference", () => {
  assert.match(card, /role="dialog"/);
  assert.match(card, /anchor: event\?\.currentTarget|request\.anchor/);
  // Placement is pure geometry (tested on its own); the card just feeds it the
  // live anchor and viewport.
  assert.match(card, /placePreviewCard\(/);
  // Escape, an outside press, and the conversation scrolling away all close it.
  assert.match(card, /event\.key !== "Escape"/);
  assert.match(card, /window\.addEventListener\("scroll", dismiss, true\)/);
  assert.match(card, /anchor\.focus\(\{ preventScroll: true \}\)/);
  // It floats on the body-level layer the context menus already use.
  assert.match(styles, /\.transcript-file-preview \{[\s\S]*?position: fixed/);
  assert.match(styles, /\.transcript-file-preview \{[\s\S]*?z-index: 60/);
});

test("markdown, chip, and tool-row references hand their element to the opener", () => {
  assert.match(markdown, /anchor: event\.currentTarget/);
  assert.match(markdown, /anchor: e\.currentTarget/);
  assert.match(shared, /anchor: event\.currentTarget/);
  assert.equal(
    toolDetails.match(/openTarget\(\{ kind: "file", path: rel \}, event\.currentTarget\)/g)
      ?.length,
    2,
  );
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const stylesSource = await loadStyles();
const markdownSource = await readFile(
  new URL("../src/components/Markdown.tsx", import.meta.url),
  "utf8",
);
const filesTabSource = await readFile(
  new URL("../src/components/workpanel/FilesTab.tsx", import.meta.url),
  "utf8",
);
const shikiSource = await readFile(
  new URL("../src/lib/shiki.ts", import.meta.url),
  "utf8",
);

/*
 * Transcript Markdown follows the Qoder conversation-body baseline
 * (docs/implementation/qoder-transcript-baseline.md): a small heading ramp,
 * a 16px paragraph rhythm, a rail quote, hairline content rules, a bordered
 * table shell, and an 8px code card with a 36px header.
 */
test("chat prose follows the Qoder heading ramp and content rules", () => {
  assert.match(stylesSource, /\.prose-chat\s*\{/);
  assert.match(stylesSource, /\.prose-chat\s*\{[^}]*line-height:\s*var\(--leading-display\)/);
  assert.match(stylesSource, /\.prose-chat h1\s*\{[^}]*font-size:\s*var\(--text-lg\)/);
  assert.match(stylesSource, /\.prose-chat h1\s*\{[^}]*margin:\s*32px 0 12px/);
  assert.match(stylesSource, /\.prose-chat h2\s*\{[^}]*font-size:\s*var\(--text-base\)/);
  assert.match(stylesSource, /\.prose-chat h3\s*\{[^}]*font-size:\s*var\(--text-md\)/);
  // Paragraphs carry 16px above every non-first sibling (Qoder `mt-4`).
  assert.match(stylesSource, /\.prose-chat p\s*\{[^}]*margin:\s*0/);
  assert.match(stylesSource, /\.prose-chat p:not\(:first-child\)\s*\{[^}]*margin-top:\s*16px/);
  // The quote is Qoder's 2px brand rail, not a tile.
  assert.match(stylesSource, /\.prose-chat blockquote\s*\{[^}]*border-left:\s*2px solid var\(--ds-accent\)/);
  assert.match(stylesSource, /\.prose-chat blockquote\s*\{[^}]*padding-left:\s*24px/);
  assert.match(stylesSource, /\.prose-chat hr\s*\{[^}]*margin:\s*40px 0/);
  assert.match(stylesSource, /\.prose-chat hr\s*\{[^}]*border-top:\s*1px solid var\(--ds-border-default\)/);
  // Links are the one brand-ink run in prose.
  assert.match(stylesSource, /\.prose-chat a\s*\{[^}]*color:\s*var\(--ds-accent\)/);
  assert.match(stylesSource, /\.prose-chat a\s*\{[^}]*text-decoration-line:\s*underline/);
  // Inline code is the code-size chip with 2px/6px padding.
  assert.match(stylesSource, /\.prose-chat code\s*\{[^}]*font-size:\s*var\(--text-md\)/);
  assert.match(stylesSource, /\.prose-chat code\s*\{[^}]*padding:\s*2px 6px/);
  // Tables: one 12px bordered shell, 36px header band, page-coloured cells
  // separated by 1px rules, no zebra, no hover wash.
  assert.match(stylesSource, /\.prose-chat \.table-wrap\s*\{[^}]*border:\s*1px solid var\(--ds-border-default\)/);
  assert.match(stylesSource, /\.prose-chat \.table-wrap\s*\{[^}]*border-radius:\s*var\(--radius-md\)/);
  assert.match(stylesSource, /\.prose-chat th\s*\{[^}]*height:\s*36px/);
  assert.match(stylesSource, /\.prose-chat th\s*\{[^}]*background:\s*transparent/);
  assert.match(stylesSource, /\.prose-chat td\s*\{[^}]*border-bottom:\s*1px solid var\(--ds-border-default\)/);
  assert.match(stylesSource, /\.prose-chat td\s*\{[^}]*background:\s*var\(--ds-bg-primary\)/);
  assert.match(stylesSource, /\.prose-chat tbody tr:last-child td\s*\{[^}]*border-bottom:\s*0/);
  assert.doesNotMatch(stylesSource, /\.prose-chat tbody tr:nth-child\(even\) td/);
  assert.doesNotMatch(stylesSource, /\.prose-chat tbody tr:hover td/);
  // Wide GFM tables stay in the transcript: full-width wrap, wrapping cells.
  assert.match(stylesSource, /\.prose-chat \.table-wrap\s*\{[^}]*width:\s*100%/);
  assert.match(stylesSource, /\.prose-chat \.table-wrap table\s*\{[^}]*width:\s*100%/);
  assert.match(
    stylesSource,
    /\.prose-chat th,\s*\.prose-chat td\s*\{[^}]*overflow-wrap:\s*anywhere/,
  );
  // Code card: Qoder's 8px corner, 36px header, 12px medium label.
  assert.match(stylesSource, /\.code-block\s*\{[^}]*border-radius:\s*var\(--radius-xs\)/);
  assert.match(stylesSource, /\.code-block\s*\{[^}]*margin:\s*12px 0/);
  assert.match(stylesSource, /\.code-block-head\s*\{[^}]*min-height:\s*36px/);
  assert.match(stylesSource, /\.code-block-lang\s*\{[^}]*font-size:\s*var\(--text-sm\)/);
  assert.match(stylesSource, /\.code-block-lang\s*\{[\s\S]*?font-family:\s*var\(--font-mono\)/);
  assert.match(stylesSource, /\.code-block-icon\s*\{[^}]*width:\s*24px/);
  assert.match(stylesSource, /\.thinking-prose\s*\{[\s\S]*?font-size:\s*var\(--text-sm\)/);
});

test("markdown renderer still streams by memoized blocks", () => {
  assert.match(markdownSource, /function useBlocks\(source: string, maxTailCodeUnits: number\)/);
  assert.match(markdownSource, /advanceMarkdownBlocks\(/);
  assert.match(markdownSource, /MAX_STREAMING_MARKDOWN_TAIL_CODE_UNITS/);
  assert.match(markdownSource, /const markdownComponents: Components =/);
  assert.match(markdownSource, /className="code-block"/);
  assert.match(markdownSource, /className="table-wrap"/);
  // The code header carries the Qoder-style icon chip beside the language.
  assert.match(markdownSource, /className="code-block-head-title"/);
  assert.match(markdownSource, /className="code-block-icon"/);
});

test("markdown resolves relative file links against a base directory", () => {
  assert.match(markdownSource, /baseDir\?: string/);
  assert.match(markdownSource, /remarkChatFileLinks/);
  assert.match(
    markdownSource,
    /toWorkspaceRel\(decoded, root, baseDir\)/,
  );
  assert.match(markdownSource, /markdownLinkFileTarget\(href, root, baseDir\)/);
  assert.match(filesTabSource, /baseDir=\{fileDirOf\(selected\)\}/);
});

test("code blocks use one-dark-pro with a single surface background", () => {
  assert.match(
    shikiSource,
    /export const THEMES = \{\s*light:\s*"one-light",\s*dark:\s*"one-dark-pro"\s*\}/,
  );
  assert.doesNotMatch(shikiSource, /github-light|github-dark/);

  // Outer card owns the one-dark / one-light editor bg once.
  assert.match(stylesSource, /\.code-block\s*\{[\s\S]*?--code-block-bg:\s*#282c34/);
  assert.match(
    stylesSource,
    /:root\[data-theme="light"\] \.code-block\s*\{[\s\S]*?--code-block-bg:\s*#fafafa/,
  );

  // No nested wash on pre/code/token spans.
  assert.match(
    stylesSource,
    /\.prose-chat \.code-block pre\s*\{[\s\S]*?background:\s*transparent !important/,
  );
  assert.match(
    stylesSource,
    /\.prose-chat \.code-block pre code\s*\{[\s\S]*?background:\s*transparent !important/,
  );
  assert.match(
    stylesSource,
    /\.code-block pre,\s*\.code-block code,[\s\S]*?background-color:\s*transparent/,
  );

  // The header band is a token fill on the editor surface, not a second plate.
  assert.match(
    stylesSource,
    /\.code-block-head\s*\{[\s\S]*?background:\s*var\(--ds-code-head-bg\)/,
  );
});

test("light theme only re-inks the Shiki plate and its controls", () => {
  /*
    The prose rules now read theme-agnostic tokens (accent, border, tile,
    text), so the light theme does not repeat them. Only the editor plate and
    the copy control, which sit on the Shiki palette, need a light ink line.
  */
  assert.doesNotMatch(
    stylesSource,
    /:root\[data-theme="light"\] \.prose-chat a\s*\{/,
  );
  assert.doesNotMatch(
    stylesSource,
    /:root\[data-theme="light"\] \.prose-chat code\s*\{/,
  );
  assert.doesNotMatch(
    stylesSource,
    /:root\[data-theme="light"\] \.prose-chat blockquote\s*\{/,
  );
  assert.doesNotMatch(
    stylesSource,
    /:root\[data-theme="light"\] \.prose-chat \.table-wrap\s*\{/,
  );
  assert.match(
    stylesSource,
    /:root\[data-theme="light"\] \.code-block \.code-copy-btn\s*\{/,
  );
});

test("streamed answers are a list of blocks, newest one fades in", () => {
  // Qoder renders each streamed block as its own markdown body, so a block
  // boundary owns its top space instead of collapsing into the previous
  // paragraph's margin.
  assert.match(markdownSource, /className="markdown-block"/);
  assert.match(markdownSource, /data-markdown-stream-block="true"/);
  assert.match(markdownSource, /streamActive=\{streaming && i === blocks\.length - 1\}/);
  assert.match(
    stylesSource,
    /\.prose-chat > \.markdown-block:not\(:first-child\) > :is\(p, div\):first-child \{\s*margin-top: 12px !important;/,
  );
  assert.match(
    stylesSource,
    /\.prose-chat > \.markdown-block:not\(:first-child\) > h1:first-child \{\s*margin-top: 28px !important;/,
  );
  // The newest block receives the stream with Qoder's 0.16s opacity fade.
  assert.match(stylesSource, /@keyframes markdown-stream-block-enter \{[\s\S]*?opacity: 0\.85;/);
  assert.match(
    stylesSource,
    /\.prose-chat > \.markdown-block\[data-markdown-stream-active="true"\] \{\s*animation: markdown-stream-block-enter 0\.16s ease-out both;/,
  );
  assert.match(
    stylesSource,
    /prefers-reduced-motion: reduce\) \{\s*\.prose-chat > \.markdown-block\[data-markdown-stream-active="true"\] \{\s*animation: none;/,
  );
  // The streaming caret still lands on the last element inside the last block.
  assert.match(
    stylesSource,
    /\.assistant-turn-fragment\.smooth-cursor \.prose-chat > \.markdown-block:last-child > :last-child:not\(ul\)/,
  );
});

test("a code card can soft-wrap long lines in place", () => {
  // Qoder's `data-wrap` toggle: the line breaks inside the card instead of
  // scrolling sideways.
  assert.match(markdownSource, /const \[wrap, setWrap\] = useState\(false\);/);
  assert.match(markdownSource, /data-wrap=\{wrap \? "true" : undefined\}/);
  assert.match(markdownSource, /aria-pressed=\{wrap\}/);
  assert.match(markdownSource, /t\("chat\.wrapLines"\)/);
  assert.match(
    stylesSource,
    /\.code-block\[data-wrap="true"\] \.code-line-text \{\s*white-space: pre-wrap;\s*overflow-wrap: anywhere;/,
  );
});

test("a code card numbers its lines without copying the numbers", () => {
  // Qoder's body is one row per source line: a gutter number that selection and
  // the clipboard skip, and the tokens on a 24px box.
  assert.match(markdownSource, /function NumberedCodeLines\(\{ code, lang \}/);
  assert.match(markdownSource, /className="code-line-number" aria-hidden/);
  assert.match(markdownSource, /<NumberedCodeLines code=\{code\} lang=\{lang\} \/>/);
  // Copy still hands over the raw fence body.
  assert.match(markdownSource, /onClick=\{\(\) => copy\(code\)\}/);
  assert.match(stylesSource, /\.code-line \{[^}]*line-height: var\(--leading-display\);/);
  assert.match(stylesSource, /\.code-line-number \{[^}]*user-select: none;/);
});

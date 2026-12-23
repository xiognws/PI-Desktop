import { readAppSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [app, main, css, english, chinese] = await Promise.all([
  readAppSource(),
  read("../src/main.tsx"),
  loadStyles(),
  read("../../../packages/i18n/src/locales/en/index.ts"),
  read("../../../packages/i18n/src/locales/zh-CN/index.ts"),
]);

test("boot keeps the shell in its boot layout and paints no startup surface", () => {
  // The launch mark window owns the pre-session screen; the renderer must not
  // draw a second boot surface behind it, and must acknowledge the frame the
  // shell actually presented instead.
  assert.match(app, /app-shell-boot/);
  assert.doesNotMatch(app, /StartupSplash/);
  assert.doesNotMatch(app, /startup-splash/);
  assert.doesNotMatch(app, /splashPhase/);
  assert.doesNotMatch(app, /useStartupAnimation/);
  assert.match(app, /api\.menuRendererReady\(\)/);
});

test("the recovery surface uses design tokens and respects reduced motion", () => {
  assert.match(css, /--motion-duration-fast:\s*150ms/);
  assert.match(css, /--motion-duration-normal:\s*200ms/);
  assert.match(css, /--motion-duration-slow:\s*300ms/);
  assert.match(css, /--motion-ease-out:\s*cubic-bezier/);
  assert.match(css, /\.startup-recovery\s*\{/);
  assert.match(css, /@keyframes startup-recovery-in/);
  assert.match(css, /@keyframes startup-recovery-bar/);
  assert.match(
    css,
    /prefers-reduced-motion:\s*reduce[\s\S]*\.startup-recovery-bar[\s\S]*animation:\s*none/,
  );
  assert.match(css, /@keyframes overlay-in/);
  assert.match(css, /@keyframes surface-in/);
  assert.match(
    css,
    /\.overlay\s*\{[\s\S]*animation:\s*overlay-in var\(--motion-duration-normal\)/,
  );
});

test("crash and empty-home title copy is catalog-backed in English and Chinese", () => {
  assert.match(english, /uiCrashed:\s*"Something went wrong with the interface"/);
  assert.match(chinese, /uiCrashed:\s*"界面出现了问题"/);
  assert.match(app, /i18n\.t\("app\.uiCrashed"\)/);
  assert.match(main, /i18n\.t\("app\.uiCrashed"/);
  assert.doesNotMatch(main, /Pi-Workspace failed to start UI/);
  assert.match(chinese, /emptyTitle:\s*"今天想做点什么？"/);
  assert.match(english, /emptyTitleTemporary:\s*"What would you like to explore temporarily\?"/);
  assert.match(chinese, /emptyTitleTemporary:\s*"临时聊点什么？"/);
  assert.match(
    chinese,
    /emptyTitleInProject:\s*"今天想在 \{\{project\}\} 里做点什么？"/,
  );
});

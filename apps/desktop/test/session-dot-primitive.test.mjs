import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildToFile } from "./helpers/esbuild-to-file.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
// Use the repo-local scratch dir: this host denies native writes to the system
// temp dir that TMPDIR/TEMP point at, so never read those here.
const scratch = join(root, "apps", "desktop", ".scratch");
const temp = await mkdtemp(join(scratch, "pi-session-dot-"));
const entry = join(temp, "dot.cjs");
const esbuild = createRequire(import.meta.url)("esbuild");
const build = buildToFile(esbuild);
await build({
  stdin: {
    contents: `
      export { SESSION_DOT_VARIANTS, sessionDotClassName, sessionStatusDotView } from "./src/lib/session-status-dot";
    `,
    resolveDir: join(root, "apps/desktop"),
    loader: "ts",
  },
  outfile: entry,
  bundle: true,
  platform: "node",
  format: "cjs",
  jsx: "automatic",
});
const require = createRequire(import.meta.url);
const {
  SESSION_DOT_VARIANTS,
  sessionDotClassName,
  sessionStatusDotView,
} = require(entry);

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

const labels = {
  backgroundRunning: "Background task running",
  draftSession: "Draft — nothing sent yet",
  finishedUnread: "Finished — unread",
  needsInput: "Needs your input",
  sessionRunning: "Session running",
  waitingForAnswer: "Waiting for your answer",
};

const ALL_STATES = [
  "background", "delegating", "draft", "idle",
  "needs-input", "stalled", "unread", "working",
];

test("every one of the eight states has its own variant — no fall-through", () => {
  assert.deepEqual(Object.keys(SESSION_DOT_VARIANTS).sort(), [...ALL_STATES].sort());
  for (const state of ALL_STATES) {
    assert.equal(typeof SESSION_DOT_VARIANTS[state].className, "string");
    assert.ok(SESSION_DOT_VARIANTS[state].className.length > 0, `${state} has a class`);
  }
});

test("each state maps to its own semantic class, not another state's", () => {
  for (const state of ALL_STATES) {
    assert.match(SESSION_DOT_VARIANTS[state].className, /\bsession-dot\b/);
    assert.match(
      SESSION_DOT_VARIANTS[state].className,
      new RegExp(`\\bsession-dot--${state}\\b`),
      `${state} paints its own class`,
    );
  }
  // No Hermes-only Tailwind token leaked into the port.
  for (const state of ALL_STATES) {
    assert.doesNotMatch(SESSION_DOT_VARIANTS[state].className, /--ui-/, `${state} has no --ui-* token`);
  }
});

test("the CSS maps every state to PI's --ds-* tokens (not Hermes --ui-*)", async () => {
  const css = await readFile(join(root, "apps", "desktop", "src", "styles", "sessions.css"), "utf8");
  const ruleFor = (state) => {
    const marker = `.session-dot--${state}`;
    const at = css.indexOf(marker);
    assert.notEqual(at, -1, `${state} has a CSS rule`);
    return css.slice(at, css.indexOf("}", at));
  };

  // needs-input is the single amber "act now" mark.
  assert.match(ruleFor("needs-input"), /--ds-warning/);
  // working is filled accent; stalled is hollow accent (same colour, no fill).
  assert.match(ruleFor("working"), /background:\s*var\(--ds-accent\)/);
  assert.match(ruleFor("stalled"), /border.*--ds-accent/);
  assert.doesNotMatch(ruleFor("stalled"), /background:\s*var\(--ds-/);
  // delegating is a dashed ring; background a plain hollow muted ring.
  assert.match(ruleFor("delegating"), /border:[^;]*dashed/);
  assert.match(ruleFor("background"), /--ds-text-muted/);
  // unread green; draft hollow faint; idle the smallest filled mark.
  assert.match(ruleFor("unread"), /--ds-success/);
  assert.match(ruleFor("draft"), /--ds-text-faint/);
  assert.match(ruleFor("idle"), /--ds-text-faint/);
  assert.match(ruleFor("idle"), /4px/, "idle is the smallest mark");
  // Hermes' --ui-* tokens do not exist in PI; none may appear.
  assert.doesNotMatch(css, /--ui-(accent|success|text-tertiary|text-quaternary)/);
});

test("only states that need a person carry the status role and an aria label", () => {
  assert.equal(SESSION_DOT_VARIANTS["needs-input"].role, "status");
  assert.equal(SESSION_DOT_VARIANTS.working.role, "status");
  assert.equal(SESSION_DOT_VARIANTS.idle.role, undefined);
  assert.equal(SESSION_DOT_VARIANTS.idle.ariaLabel, undefined);
});

test("the view resolves aria/title from labels without deciding priority", () => {
  const needs = sessionStatusDotView({ state: "needs-input", labels });
  assert.equal(needs.ariaLabel, labels.needsInput);
  assert.equal(needs.title, labels.waitingForAnswer);
  const stalled = sessionStatusDotView({ state: "stalled", labels });
  assert.equal(stalled.ariaLabel, labels.sessionRunning);
  const idle = sessionStatusDotView({ state: "idle", labels, color: "#abc123" });
  assert.equal(idle.color, "#abc123", "idle inherits the caller's project colour");
  assert.equal(needs.color, null, "live states never inherit a tint over their semantic mark");
});

test("sessionDotClassName agrees with the variant table", () => {
  for (const state of ALL_STATES) {
    assert.equal(sessionDotClassName(state), SESSION_DOT_VARIANTS[state].className);
  }
});

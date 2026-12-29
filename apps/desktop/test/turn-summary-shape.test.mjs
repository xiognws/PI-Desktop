import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { missingTurnSummarySections, ensureTurnSummarySections } = await import(
  "../src/lib/turn-summary-shape.ts"
);

/*
 * The render layer cannot make a model follow the prompt, so it marks what the
 * model left out instead of hiding the gap. These tests pin both halves: which
 * headings count as present, and that only the missing ones are named.
 */

const COMPLETE = [
  "## 结论",
  "Done.",
  "",
  "## 改动",
  "One file.",
  "",
  "## 验证",
  "Ran the suite.",
  "",
  "## 风险与待定",
  "None.",
].join("\n");

test("a complete summary is left exactly as authored", () => {
  assert.deepEqual(missingTurnSummarySections(COMPLETE), []);
  const note = (missing) => `NOTE ${missing.join(",")}`;
  assert.equal(ensureTurnSummarySections(COMPLETE, note), COMPLETE);
});

test("English headings and the bilingual slash form both count", () => {
  const english = ["## Result", "a", "## Changes", "b", "## Verification", "c",
    "## Risks and open decisions", "d"].join("\n");
  assert.deepEqual(missingTurnSummarySections(english), []);

  const bilingual = ["## 结论 / Result", "a", "## 改动 / Changes", "b",
    "## 验证 / Verification", "c", "## 风险与待定 / Risks and open decisions", "d"].join("\n");
  assert.deepEqual(missingTurnSummarySections(bilingual), []);
});

test("a dropped section is reported by name in prompt order", () => {
  const droppedVerification = COMPLETE.replace(/\n## 验证\nRan the suite\.\n/, "\n");
  assert.deepEqual(missingTurnSummarySections(droppedVerification), ["验证"]);
});

test("heading level matters: a ### title does not satisfy a ## section", () => {
  const wrongLevel = "## 结论\na\n### 改动\nb\n## 验证\nc\n## 风险与待定\nd";
  assert.deepEqual(missingTurnSummarySections(wrongLevel), ["改动"]);
});

test("several missing sections keep the order the prompt prescribes", () => {
  const onlyResult = "## 结论\nDone.";
  assert.deepEqual(missingTurnSummarySections(onlyResult), ["改动", "验证", "风险与待定"]);
});

test("the notice is appended after the authored text, never inside it", () => {
  const partial = "## 结论\nDone.";
  const note = (missing) => `(Sections the assistant left out: ${missing.join(" / ")})`;
  const rendered = ensureTurnSummarySections(partial, note);
  assert.equal(rendered, `${partial}\n\n(Sections the assistant left out: 改动 / 验证 / 风险与待定)`);
  assert.ok(rendered.startsWith(partial));
});

test("empty content never grows a notice", () => {
  assert.deepEqual(missingTurnSummarySections(""), []);
  const note = () => "SHOULD NOT APPEAR";
  assert.equal(ensureTurnSummarySections("", note), "");
  assert.equal(ensureTurnSummarySections("   \n ", note), "   \n ");
});

test("a trailing newline before the notice is not doubled", () => {
  const partial = "## 结论\nDone.\n\n";
  const note = (missing) => `+${missing.join(",")}`;
  assert.equal(ensureTurnSummarySections(partial, note), "## 结论\nDone.\n\n+改动,验证,风险与待定");
});

/**
 * Element picking for the embedded browser (ADR 0423): the pure half.
 *
 * The view owns injection and the console channel; everything that decides *what an
 * annotation is* and *what the agent receives* is here, so it can be tested without
 * Electron, a page, or a click.
 */
import assert from "node:assert/strict";
import test from "node:test";

const { PICK_PREFIX, PICKER_SCRIPT, PICKER_STOP_SCRIPT, parsePick, annotationPrompt } =
  await import("../electron/main/browser-picker.ts");

const ANNOTATION = {
  selector: "button.primary",
  tag: "button",
  label: "button.primary",
  text: "  Save   changes ",
  box: { x: 12, y: 34, width: 120, height: 40 },
  style: { color: "rgb(255, 255, 255)", "background-color": "rgb(76, 141, 255)" },
  url: "http://localhost:5173/settings",
};

test("a pick line parses into an annotation", () => {
  const message = `${PICK_PREFIX}${JSON.stringify({ kind: "pick", annotation: ANNOTATION })}`;
  const parsed = parsePick(message);
  assert.equal(parsed?.kind, "pick");
  assert.equal(parsed.annotation.selector, "button.primary");
  assert.equal(parsed.annotation.tag, "button");
  assert.deepEqual(parsed.annotation.box, { x: 12, y: 34, width: 120, height: 40 });
  assert.equal(parsed.annotation.style["background-color"], "rgb(76, 141, 255)");
});

test("Escape is a cancel, not a pick", () => {
  const parsed = parsePick(`${PICK_PREFIX}${JSON.stringify({ kind: "cancel" })}`);
  assert.deepEqual(parsed, { kind: "cancel" });
});

test("page noise and malformed payloads are not picks", () => {
  assert.equal(parsePick("Failed to load resource: 404"), null);
  assert.equal(parsePick(`${PICK_PREFIX}not json`), null);
  // A pick without a selector cannot be resolved later, so it is refused rather
  // than passed on half-filled.
  assert.equal(
    parsePick(`${PICK_PREFIX}${JSON.stringify({ kind: "pick", annotation: { tag: "div" } })}`),
    null,
  );
});

test("the payload is bounded", () => {
  const long = {
    ...ANNOTATION,
    selector: "#" + "a".repeat(900),
    text: "b".repeat(900),
  };
  const parsed = parsePick(`${PICK_PREFIX}${JSON.stringify({ kind: "pick", annotation: long })}`);
  assert.ok(parsed.annotation.selector.length <= 400);
  assert.ok(parsed.annotation.text.length <= 240);
});

test("the prompt names the element and keeps the user's words first", () => {
  const prompt = annotationPrompt(ANNOTATION, "make this rounder");
  assert.ok(prompt.startsWith("make this rounder\n\n"), prompt);
  assert.match(prompt, /<selected-element url="http:\/\/localhost:5173\/settings">/);
  assert.match(prompt, /selector: button\.primary/);
  assert.match(prompt, /element: button\.primary/);
  assert.match(prompt, /box: 120×40 @ 12,34/);
  // Whitespace in the element's text is collapsed: the model reads one line.
  assert.match(prompt, /text: Save changes/);
  assert.match(prompt, /styles: color: rgb\(255, 255, 255\); background-color: rgb\(76, 141, 255\)/);
  assert.match(prompt, /<\/selected-element>$/);
});

test("a pick with no instruction is still a usable message", () => {
  const prompt = annotationPrompt({ ...ANNOTATION, text: "" });
  assert.ok(prompt.startsWith("<selected-element"), prompt);
  assert.doesNotMatch(prompt, /^text:/m);
});

test("the injected script installs once, draws a box, and listens for Escape", () => {
  // The script is the contract with an arbitrary page: it must be self-contained,
  // idempotent, and must not depend on any global the page might own.
  assert.match(PICKER_SCRIPT, /window\.__piPickerInstalled/);
  assert.match(PICKER_SCRIPT, /__pi_pick_overlay__/);
  assert.match(PICKER_SCRIPT, /addEventListener\("click", onClick, true\)/);
  assert.match(PICKER_SCRIPT, /event\.key !== "Escape"/);
  assert.match(PICKER_SCRIPT, /console\.log\(PREFIX \+ JSON\.stringify/);
  assert.match(PICKER_STOP_SCRIPT, /__pi_pick_overlay__/);
  // A pick keeps the picker armed: several elements belong to one instruction.
  const clickHandler = PICKER_SCRIPT.slice(PICKER_SCRIPT.indexOf("const onClick"));
  assert.doesNotMatch(clickHandler.slice(0, clickHandler.indexOf("function stop")), /stop\(\);/);
  // Escape is still the way out.
  const keyHandler = PICKER_SCRIPT.slice(PICKER_SCRIPT.indexOf("const onKey"));
  assert.match(keyHandler.slice(0, keyHandler.indexOf("const onClick")), /stop\(\);/);
  // No framework, no network, no eval of page content.
  assert.doesNotMatch(PICKER_SCRIPT, /fetch\(|XMLHttpRequest|eval\(/);
});

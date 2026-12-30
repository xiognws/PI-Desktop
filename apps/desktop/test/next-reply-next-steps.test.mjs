import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const rendererUrl = new URL("../resources/plugins/local.next-reply/renderer.mjs", import.meta.url);
const rendererSource = await readFile(rendererUrl, "utf8");

// Node ships an English `navigator`; the card picks its labels from it.
Object.defineProperty(globalThis, "navigator", { value: { language: "zh-CN" }, configurable: true });

function fakePi() {
  const calls = [];
  const registrations = [];
  return {
    calls,
    registrations,
    dispatch: (name, payload) => {
      calls.push({ name, payload });
      return Promise.resolve();
    },
    slots: {
      register: (config) => {
        registrations.push(config);
        return () => {};
      },
    },
  };
}

const SUMMARY = [
  "## 问题是什么",
  "卡片没有端到端验证过。",
  "",
  "## 结论",
  "改成可验证的用例。",
  "",
  "## 下一步建议",
  "1. 重启应用后跑一次带后台作业的请求",
  "2. **点一下卡片**里的某条建议",
  "",
  "## 风险与待定",
  "- 无",
].join("\n");

const PLAIN = ["## 结论", "普通回答，没有下一步建议段落。", "", "## 验证", "无"].join("\n");

/** Loads the shipped renderer extension against a fake host and returns its card. */
async function loadCard(pi) {
  const mod = await import(`${rendererUrl.href}?v=${Math.random()}`);
  mod.onLoad(pi);
  const card = pi.registrations.find(config => config.slot === "entryExtra");
  assert.ok(card, "the plugin must register an entryExtra card");
  return card.component;
}

test("renders the summary's next steps as clickable options under the reply", async () => {
  const pi = fakePi();
  const Card = await loadCard(pi);

  const html = renderToStaticMarkup(
    React.createElement(Card, { message: { id: "a1", role: "assistant", content: SUMMARY }, sessionId: "s1" })
  );

  assert.match(html, /下一步建议/, "the card takes the section title");
  assert.ok(html.includes("重启应用后跑一次带后台作业的请求"), "first step is rendered");
  assert.ok(html.includes("**点一下卡片**里的某条建议"), "second step is rendered verbatim");
  assert.equal((html.match(/<button/g) || []).length, 3, "two steps plus the dismiss button");
  assert.ok(!html.includes("建议下一句"), "the predicted-reply title is replaced, not shown alongside");
  assert.ok(!html.includes("普通回答"), "steps come from the section, not the body");
  assert.deepEqual(pi.calls, [], "no model call is dispatched while the section supplies the steps");
});

test("falls back to the predicted next reply when the reply has no next-steps section", async () => {
  const pi = fakePi();
  const Card = await loadCard(pi);

  const html = renderToStaticMarkup(
    React.createElement(Card, { message: { id: "a2", role: "assistant", content: PLAIN }, sessionId: "s1" })
  );

  assert.equal(html, "", "nothing renders until a suggestion arrives");
});

test("a click submits exactly that step as the user's message", async () => {
  // The card's handlers need a React that can be driven outside a DOM, so the
  // shipped module body runs against a stubbed element factory.
  const loaded = loadStubbedRenderer();
  const pi = fakePi();
  loaded.onLoad(pi);
  const Card = pi.registrations.find(config => config.slot === "entryExtra").component;

  const tree = Card({ message: { id: "a3", role: "assistant", content: SUMMARY }, sessionId: "s1" });
  const buttons = [];
  const walk = node => {
    if (Array.isArray(node)) { for (const child of node) walk(child); return; }
    if (!node || typeof node !== "object") return;
    if (node.type === "button" && node.props?.onClick) buttons.push(node);
    for (const child of node.children || []) walk(child);
  };
  walk(tree);

  assert.equal(buttons.length, 3, "two steps plus dismiss");
  const second = buttons.find(button => button.props.title === "点一下执行这一步" && button.children.includes("**点一下卡片**里的某条建议"));
  assert.ok(second, "each step carries the run-this-step hint");
  second.props.onClick();

  assert.deepEqual(pi.calls.map(call => call.name), ["composer.submit"]);
  assert.equal(pi.calls[0].payload.text, "**点一下卡片**里的某条建议", "the clicked step is sent verbatim");
  await loaded.dispose();
});

test("steps present: the polling effect returns without starting a model call", async () => {
  const loaded = loadStubbedRenderer();
  const pi = fakePi();
  loaded.onLoad(pi);
  const Card = pi.registrations.find(config => config.slot === "entryExtra").component;

  Card({ message: { id: "a4", role: "assistant", content: SUMMARY }, sessionId: "s1" });
  const cleanups = loaded.runEffects();
  assert.deepEqual(cleanups, [undefined], "the effect opts out of polling");
  assert.deepEqual(pi.calls, [], "no suggestion.get is dispatched");
});

test("no section: the polling effect still asks the model for a suggestion", async () => {
  const loaded = loadStubbedRenderer();
  const pi = fakePi();
  loaded.onLoad(pi);
  const Card = pi.registrations.find(config => config.slot === "entryExtra").component;

  Card({ message: { id: "a5", role: "assistant", content: PLAIN }, sessionId: "s1" });
  const cleanups = loaded.runEffects();
  assert.equal(typeof cleanups[0], "function", "the effect installs a timer cleanup");

  await new Promise(resolve => setTimeout(resolve, 1700));
  assert.deepEqual(pi.calls.map(call => [call.name, call.payload?.method]), [["plugin.call", "suggestion.get"]]);
  cleanups[0]();
});

/**
 * Evaluates the shipped module body with a React stand-in that records elements
 * and defers effects, so handlers and effects can be driven without a DOM.
 */
function loadStubbedRenderer() {
  const body = rendererSource
    .replace(/^import React from 'react';\s*$/m, "")
    .replace(/export function /g, "function ");
  const effects = [];

  const ReactStub = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: initial => [typeof initial === "function" ? initial() : initial, () => {}],
    useEffect: (fn) => { effects.push(fn); },
    useMemo: fn => fn(),
  };

  const module = { exports: {} };
  const factory = new Function("React", "pi", "module", "exports", `${body}\nreturn { onLoad, onUnload };`);
  const exported = factory(ReactStub, undefined, module, module.exports);

  return {
    onLoad: (pi) => exported.onLoad(pi),
    runEffects: () => effects.splice(0, effects.length).map(fn => fn()),
    dispose: async () => exported.onUnload(),
  };
}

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

/** Loads the shipped renderer extension against a fake host and returns its card. */
async function loadCard(pi) {
  const mod = await import(`${rendererUrl.href}?v=${Math.random()}`);
  mod.onLoad(pi);
  const card = pi.registrations.find(config => config.slot === "entryExtra");
  assert.ok(card, "the plugin must register an entryExtra card");
  return card.component;
}

test("the card renders nothing until the host hands it options", async () => {
  const pi = fakePi();
  const Card = await loadCard(pi);

  // SSR runs useState but not useEffect, so the polling that would fetch the
  // options never starts and the card has nothing to show yet. This is the
  // regression guard: the old build parsed the reply's own 下一步建议 section
  // and rendered it synchronously, with no host call at all.
  const html = renderToStaticMarkup(
    React.createElement(Card, { message: { id: "a1", role: "assistant", content: "## 下一步建议\n1. 直接显示" }, sessionId: "s1" })
  );

  assert.equal(html, "", "a 下一步建议 section in the reply no longer renders on its own");
  assert.deepEqual(pi.calls, [], "no dispatch happens during the initial render");
});

test("the polling effect always asks the host for options, even with a section in the reply", async () => {
  const loaded = loadStubbedRenderer();
  const pi = fakePi();
  loaded.onLoad(pi);
  const Card = pi.registrations.find(config => config.slot === "entryExtra").component;

  loaded.render(Card, { message: { id: "a5", role: "assistant", content: "## 下一步建议\n1. 某步" }, sessionId: "s1" });
  await new Promise(resolve => setTimeout(resolve, 1700));
  assert.deepEqual(
    pi.calls.map(call => [call.name, call.payload?.method]),
    [["plugin.call", "suggestion.get"]],
    "the card asks the host for its options instead of reading the reply"
  );
  loaded.dispose();
});

test("a click submits exactly that option as the user's message", async () => {
  const loaded = loadStubbedRenderer();
  const pi = fakePi();
  pi.dispatch = (name, payload) => {
    pi.calls.push({ name, payload });
    if (payload?.method === "suggestion.get") {
      return Promise.resolve({ sessionId: "s1", messageId: "a3", texts: ["先看日志", "再看代码"], createdAt: Date.now() });
    }
    return Promise.resolve();
  };
  loaded.onLoad(pi);
  const Card = pi.registrations.find(config => config.slot === "entryExtra").component;

  loaded.render(Card, { message: { id: "a3", role: "assistant", content: "any reply" }, sessionId: "s1" });
  // The first poll fires after the 1500ms lead-in; let it resolve and the card
  // re-render with the two stored options before looking for the buttons.
  await new Promise(resolve => setTimeout(resolve, 1700));

  const tree = loaded.current();
  const buttons = collectButtons(tree);
  assert.equal(buttons.length, 3, "two options plus dismiss");
  const first = buttons.find(button => button.props.title === "点一下直接发送" && button.children.includes("先看日志"));
  assert.ok(first, "each option carries the send hint");
  first.props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.deepEqual(pi.calls.map(call => call.name).filter(name => name === "composer.submit"), ["composer.submit"]);
  const submit = pi.calls.find(call => call.name === "composer.submit");
  assert.equal(submit.payload.text, "先看日志", "the clicked option is sent verbatim");
  await loaded.dispose();
});

/**
 * Evaluates the shipped module body with a React stand-in that records elements,
 * runs deferred effects with dependency comparison, and re-renders when a setter
 * fires — enough to drive the card's async option fetch and click handler
 * without a DOM.
 */
function loadStubbedRenderer() {
  const body = rendererSource
    .replace(/^import React from 'react';\s*$/m, "")
    .replace(/export function /g, "function ");

  let slots = [];
  let slotIndex = 0;
  let effectSlots = [];
  let effectIndex = 0;
  let currentTree = null;
  let currentProps = null;
  let CurrentComponent = null;
  let rerender = null;

  const shallowEqual = (a, b) => {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    return a.every((value, index) => Object.is(value, b[index]));
  };

  const ReactStub = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: initial => {
      const index = slotIndex++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      const set = next => {
        slots[index] = typeof next === "function" ? next(slots[index]) : next;
        if (rerender) rerender();
      };
      return [slots[index], set];
    },
    useEffect: (fn, deps) => {
      const index = effectIndex++;
      const prev = effectSlots[index];
      if (prev && shallowEqual(prev.deps, deps)) return;
      effectSlots[index] = { deps, cleanup: prev?.cleanup };
      const cleanup = fn();
      effectSlots[index].cleanup = cleanup;
    },
    useMemo: fn => fn(),
  };

  const module = { exports: {} };
  const factory = new Function("React", "pi", "module", "exports", `${body}\nreturn { onLoad, onUnload };`);
  const exported = factory(ReactStub, undefined, module, module.exports);

  function render(Component, props) {
    CurrentComponent = Component;
    currentProps = props;
    slotIndex = 0;
    effectIndex = 0;
    currentTree = Component(props);
    rerender = () => render(CurrentComponent, currentProps);
  }

  return {
    onLoad: (pi) => exported.onLoad(pi),
    render,
    current: () => currentTree,
    dispose: async () => {
      // Run every pending effect cleanup so no poll timer outlives the test.
      for (const slot of effectSlots) if (typeof slot?.cleanup === "function") slot.cleanup();
      effectSlots = [];
      await exported.onUnload();
    },
  };
}

/** Flattens a stub element tree and returns every button node with an onClick. */
function collectButtons(node) {
  const buttons = [];
  const walk = n => {
    if (Array.isArray(n)) { for (const child of n) walk(child); return; }
    if (!n || typeof n !== "object") return;
    if (n.type === "button" && n.props?.onClick) buttons.push(n);
    for (const child of n.children || []) walk(child);
  };
  walk(node);
  return buttons;
}

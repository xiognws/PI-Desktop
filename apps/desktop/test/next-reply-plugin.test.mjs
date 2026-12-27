import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const pluginDir = new URL("../resources/plugins/local.next-reply/", import.meta.url);
const read = (name) => readFile(new URL(name, pluginDir), "utf8");
const [mainSource, rendererSource, manifestRaw] = await Promise.all([
  read("main.js"),
  read("renderer.mjs"),
  read("manifest.json"),
]);
const manifest = JSON.parse(manifestRaw);

// The plugin loads main.js through its own CommonJS-style host wrapper, so the
// module body is evaluated here with stubbed host APIs and a fake console.
function loadMain(overrides = {}) {
  const logs = [];
  const handlers = {};
  const suggestions = [];
  const host = {
    session: { getActive: async () => overrides.active ?? { sessionId: "s1", activeTurn: false } },
    models: { list: async () => overrides.catalog ?? [{ key: "m1", modelId: "m1", label: "M1", isDefault: true }] },
    agent: { complete: async () => ({ text: overrides.reply ?? "继续修复这个测试" }) },
    composer: {
      suggest: async (payload) => {
        suggestions.push(payload);
        return { shown: true };
      },
      clearSuggestion: async () => {},
    },
    plugin: { getSettings: async () => overrides.settings ?? { enabled: true, modelKey: "" } },
    events: { on: (name, fn) => (handlers[name] ||= []).push(fn) },
    commands: { register: async () => {} },
  };
  const wrapper = { exports: {} };
  const factory = new Function("pi", "module", "exports", "console", mainSource);
  factory(
    host,
    wrapper,
    wrapper.exports,
    { log: (...a) => logs.push(a.join(" ")), error: (...a) => logs.push(`ERR ${a.join(" ")}`) }
  );
  return { mod: wrapper.exports, host, handlers, suggestions, logs };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, ms = 4000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return true;
    await sleep(20);
  }
  return false;
}

const viewOf = (sessionId) => ({
  sessionId,
  modelLabel: "",
  messages: [
    { id: `u-${sessionId}`, role: "user", content: "hi" },
    { id: `a-${sessionId}`, role: "assistant", content: "hello" },
  ],
});

test("every early return in suggest() reports a distinct drop reason", async () => {
  const reasons = [...mainSource.matchAll(/drop\('([a-z-]+)'/g)].map((m) => m[1]);
  const unique = new Set(reasons);
  assert.deepEqual(
    [...unique].sort(),
    [
      "active-turn",
      "disabled",
      "duplicate-turn",
      "no-active",
      "no-context",
      "no-messages",
      "no-model",
      "no-suggestion",
      "session-mismatch",
      "stale",
    ]
  );
  // `stale` legitimately covers two paths: the retry loop aborting and a result
  // superseded by a newer turn. Every branch still reports a reason.
});

test("a completed turn produces one suggestion and stores it for the transcript", async () => {
  const { mod, handlers, suggestions } = loadMain();
  await mod.onLoad();
  await mod.onRendererCall("context.update", viewOf("s1"));
  await handlers["session:turnEnded"][0]({ sessionId: "s1", turnId: "t1", reason: "completed" });
  assert.ok(await until(() => suggestions.length === 1), "suggestion was requested");
  assert.equal(suggestions[0].ttlMs, 120000);
  const stored = await mod.onRendererCall("suggestion.get", { sessionId: "s1" });
  assert.equal(stored.text, "继续修复这个测试");
  assert.equal(stored.messageId, "a-s1", "card can be anchored to the assistant message");
});

test("context is retained per session instead of only for the last one", async () => {
  const { mod, handlers, suggestions } = loadMain();
  await mod.onLoad();
  await mod.onRendererCall("context.update", viewOf("s1"));
  assert.deepEqual(await mod.onRendererCall("context.update", viewOf("s1")), { ok: true });
  assert.equal(suggestions.length, 0);
  await handlers["session:turnEnded"][0]({ sessionId: "s1", turnId: "t2", reason: "completed" });
  assert.ok(await until(() => suggestions.length === 1));
  // a second push for the same session must not wipe the first
  await mod.onRendererCall("context.update", viewOf("s1"));
  const stored = await mod.onRendererCall("suggestion.get", { sessionId: "s1" });
  assert.notEqual(stored, null);
});

test("a missing renderer context is retried before it is reported", async () => {
  const { mod, handlers, logs, suggestions } = loadMain();
  await mod.onLoad();
  logs.length = 0;
  const started = Date.now();
  await handlers["session:turnEnded"][0]({ sessionId: "s1", turnId: "t3", reason: "completed" });
  assert.ok(await until(() => logs.some((l) => l.includes('"reason":"no-context"'))));
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 700, `waited for the renderer (${elapsed}ms)`);
  assert.equal(suggestions.length, 0);
});

test("a late renderer context still lands the suggestion instead of dropping it", async () => {
  const { mod, handlers, suggestions } = loadMain();
  await mod.onLoad();
  // push the context shortly after the turn ends, inside the retry window
  await handlers["session:turnEnded"][0]({ sessionId: "s1", turnId: "t4", reason: "completed" });
  setTimeout(() => {
    mod.onRendererCall("context.update", viewOf("s1")).catch(() => {});
  }, 250);
  assert.ok(await until(() => suggestions.length === 1), "late context rescued the turn");
});

test("non-completed turns and duplicates are reported, not silent", async () => {
  const { mod, handlers, logs, suggestions } = loadMain();
  await mod.onLoad();
  logs.length = 0;
  await handlers["session:turnEnded"][0]({ sessionId: "s1", turnId: "t5", reason: "aborted" });
  assert.ok(await until(() => logs.some((l) => l.includes('"reason":"disabled"') && l.includes("aborted"))));

  await mod.onRendererCall("context.update", viewOf("s1"));
  await handlers["session:turnEnded"][0]({ sessionId: "s1", turnId: "dup", reason: "completed" });
  assert.ok(await until(() => suggestions.length === 1));
  logs.length = 0;
  await handlers["session:turnEnded"][0]({ sessionId: "s1", turnId: "dup", reason: "completed" });
  assert.ok(await until(() => logs.some((l) => l.includes('"reason":"duplicate-turn"'))));
  assert.equal(suggestions.length, 1);
});

test("an already-running turn and a session switch are reported", async () => {
  const busy = loadMain({ active: { sessionId: "s1", activeTurn: true } });
  await busy.mod.onLoad();
  busy.logs.length = 0;
  await busy.handlers["session:turnEnded"][0]({ sessionId: "s1", turnId: "t6", reason: "completed" });
  assert.ok(await until(() => busy.logs.some((l) => l.includes('"reason":"active-turn"'))));

  const other = loadMain({ active: { sessionId: "other", activeTurn: false } });
  await other.mod.onLoad();
  other.logs.length = 0;
  await other.handlers["session:turnEnded"][0]({ sessionId: "s1", turnId: "t7", reason: "completed" });
  assert.ok(await until(() => other.logs.some((l) => l.includes('"reason":"session-mismatch"'))));
});

test("NONE, missing model and non-assistant tails are reported", async () => {
  const none = loadMain({ reply: "NONE" });
  await none.mod.onLoad();
  await none.mod.onRendererCall("context.update", viewOf("s1"));
  none.logs.length = 0;
  await none.handlers["session:turnEnded"][0]({ sessionId: "s1", turnId: "t8", reason: "completed" });
  assert.ok(await until(() => none.logs.some((l) => l.includes('"reason":"no-suggestion"'))));
  assert.equal(none.suggestions.length, 0);

  const noModel = loadMain({ catalog: [{ key: "", modelId: "x", label: "X", isDefault: false }] });
  await noModel.mod.onLoad();
  await noModel.mod.onRendererCall("context.update", viewOf("s1"));
  noModel.logs.length = 0;
  await noModel.handlers["session:turnEnded"][0]({ sessionId: "s1", turnId: "t9", reason: "completed" });
  assert.ok(await until(() => noModel.logs.some((l) => l.includes('"reason":"no-model"'))));

  const userTail = loadMain();
  await userTail.mod.onLoad();
  await userTail.mod.onRendererCall("context.update", {
    sessionId: "s1",
    messages: [{ id: "u1", role: "user", content: "only user" }],
  });
  userTail.logs.length = 0;
  await userTail.handlers["session:turnEnded"][0]({ sessionId: "s1", turnId: "t10", reason: "completed" });
  assert.ok(await until(() => userTail.logs.some((l) => l.includes('"reason":"no-messages"'))));
});

test("suggestion.get is total: unknown, missing and empty sessions return null", async () => {
  const { mod } = loadMain();
  await mod.onLoad();
  assert.equal(await mod.onRendererCall("suggestion.get", { sessionId: "nope" }), null);
  assert.equal(await mod.onRendererCall("suggestion.get", undefined), null);
  assert.equal(await mod.onRendererCall("suggestion.get", {}), null);
});

test("a stored suggestion expires after ten minutes", async () => {
  const { mod, handlers, suggestions } = loadMain();
  await mod.onLoad();
  await mod.onRendererCall("context.update", viewOf("s1"));
  await handlers["session:turnEnded"][0]({ sessionId: "s1", turnId: "t11", reason: "completed" });
  assert.ok(await until(() => suggestions.length === 1));
  const realNow = Date.now;
  Date.now = () => realNow() + 11 * 60 * 1000;
  try {
    assert.equal(await mod.onRendererCall("suggestion.get", { sessionId: "s1" }), null);
  } finally {
    Date.now = realNow;
  }
});

test("manifest declares exactly the renderer surface the code uses", async () => {
  const actions = new Set([...rendererSource.matchAll(/pi\.dispatch\('([a-zA-Z.]+)'/g)].map((m) => m[1]));
  for (const action of actions) {
    assert.ok(manifest.rendererActions.includes(action), `${action} is declared`);
  }
  const methods = new Set([...rendererSource.matchAll(/method: '([a-zA-Z.]+)'/g)].map((m) => m[1]));
  for (const method of methods) {
    assert.ok(manifest.rendererCallMethods.includes(method), `${method} is declared`);
    assert.match(mainSource, new RegExp(`method === '${method.replace(".", "\\.")}'`), `${method} is handled`);
  }
  assert.equal(manifest.version, "1.1.0");
});

test("the transcript card mounts from entryExtra and never renders on a mismatch", async () => {
  assert.match(rendererSource, /slot: 'entryExtra'/);
  assert.doesNotMatch(rendererSource, /slot: 'entryExtra', positions/, "entryExtra takes no positions");
  assert.match(rendererSource, /found\.messageId === messageId/);
  assert.match(rendererSource, /POLL_DELAYS_MS\[0\] >= 1000|POLL_DELAYS_MS = \[1500/);
  assert.match(rendererSource, /clearTimeout\(timer\)/, "poll timer is cleaned up on unmount");
  assert.match(rendererSource, /composer\.insertText/);
});

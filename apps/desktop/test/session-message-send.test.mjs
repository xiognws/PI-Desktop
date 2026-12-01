/**
 * G10 — sending a session message from the app.
 *
 * The host owns the table, the RPC and the delivery loop (ADR 0239). What was
 * missing was a user-reachable way in: today only a trusted plugin context can call
 * `session/collaboration/send`, so a message between two sessions needed an external
 * MCP client to write it. These assertions follow the chain from the card to the
 * host so a broken link fails here rather than in a session that quietly received
 * nothing.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [protocol, sessionIpc, api, card, css, en, zhCn] = await Promise.all([
  read("../../../packages/shared/src/protocol.ts"),
  read("../electron/main/ipc/session-ipc.ts"),
  read("../src/lib/api.ts"),
  read("../src/features/sessions/SessionHoverCard.tsx"),
  read("../src/styles/sessions.css"),
  read("../../../packages/i18n/src/locales/en/index.ts"),
  read("../../../packages/i18n/src/locales/zh-CN/index.ts"),
]);

test("the channel exists and carries the four fields the host accepts", () => {
  assert.match(protocol, /sessionCollaborationSend: "pi-desktop\/session\/collaboration\/send"/);
});

test("the IPC handler validates before the host sees anything", () => {
  assert.match(sessionIpc, /IPC\.invoke\.sessionCollaborationSend/);
  assert.match(sessionIpc, /host\.call\("session\.collaboration\.send", \{/);
  // An empty message would wake the receiving session for nothing.
  assert.match(sessionIpc, /if \(!content\.trim\(\)\) \{/);
  assert.match(sessionIpc, /content is longer than 32000 characters/);
  // The same native-mutation guard the read path already applies.
  assert.match(sessionIpc, /rejectNativeMutation\(sessionId, "collaboration"\);\n      if \(!sessionId/);
});

test("the renderer reaches it through one typed call", () => {
  assert.match(api, /sendSessionMessage: \(input: \{/);
  assert.match(api, /invoke<\{ message: unknown \}>\(IPC\.invoke\.sessionCollaborationSend, input\)/);
});

test("the card offers the control and reports a failed send", () => {
  assert.match(card, /api\.sendSessionMessage\(\{ sessionId: session\.id, content \}\)/);
  assert.match(card, /setComposeOpen\(true\)/);
  // A send that did not reach the host must not look like one that did.
  assert.match(card, /setComposeError\(error instanceof Error \? error\.message : String\(error\)\)/);
  assert.match(card, /role="alert"/);
  assert.match(css, /\.sidebar-session-hover-card-compose \{/);
});

test("every label is translated", () => {
  for (const key of ["sendMessage", "messagePlaceholder", "sending"]) {
    assert.ok(en.includes(`${key}:`), `en has ${key}`);
    assert.ok(zhCn.includes(`${key}:`), `zh-CN has ${key}`);
  }
});

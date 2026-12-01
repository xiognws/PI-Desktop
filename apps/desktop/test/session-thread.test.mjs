/**
 * G10 — the session thread.
 *
 * The host already sends `recentExchanges` (bounded to four) and the card already
 * drew a sample of two, peer and preview only. A conversation needs the direction,
 * the state and the time of each exchange, and all of them, or a stuck hand-off
 * looks the same as a finished one.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [card, css, shared] = await Promise.all([
  read("../src/features/sessions/SessionHoverCard.tsx"),
  read("../src/styles/sessions.css"),
  read("../../../packages/shared/src/session-collaboration.ts"),
]);

test("every exchange the host sent is rendered, not a sample", () => {
  // The old renderer sliced to two; a bounded list of four is already small
  // enough to show whole.
  assert.doesNotMatch(card, /recentExchanges\.slice\(/);
  assert.match(card, /\{summary\.recentExchanges\.map\(\(exchange\) => \(/);
});

test("an exchange says which way it went, in what state, and when", () => {
  assert.match(card, /data-direction=\{exchange\.direction\}/);
  assert.match(card, /data-status=\{exchange\.status\}/);
  assert.match(card, /exchange\.direction === "incoming" \? "←" : "→"/);
  assert.match(card, /t\(collaborationStatusKey\(exchange\.status\)\)/);
  assert.match(card, /timestamp\(exchange\.createdAt\)/);
});

test("the peer is a link, and an unavailable one is not", () => {
  assert.match(card, /sessionReferenceAvailable\(exchange\.peer\)/);
  assert.match(card, /aria-label=\{referenceOpenLabel\(exchange\.peer\)\}/);
  assert.match(card, /onClick=\{\(\) => openSessionReference\(exchange\.peer\)\}/);
  // A session that is gone is shown, not offered as a destination.
  assert.match(card, /data-session-link-unavailable="true"/);
});

test("the styles mark a failed exchange without opening the other session", () => {
  assert.match(css, /\.sidebar-session-hover-card-exchange-head \{/);
  assert.match(css, /\.sidebar-session-hover-card-peer-link:hover \{/);
  assert.match(css, /li\[data-status="failed"\] \.sidebar-session-hover-card-exchange-meta/);
});

test("the host contract still promises direction, status and time", () => {
  assert.match(shared, /recentExchanges: Array<\{/);
  assert.match(shared, /direction: "incoming" \| "outgoing";/);
  assert.match(shared, /status: SessionMessageStatus;/);
  assert.match(shared, /createdAt: string;/);
});

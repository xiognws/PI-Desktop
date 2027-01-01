/**
 * The workbench's knowledge exit is a separate, narrow channel.
 *
 * `knowledge.*` is the client's shared module: it takes a `scope`, and two of
 * its scopes point at `pi.sqlite`. The workbench window loads external content,
 * so it must not be able to choose a scope at all — this channel fixes it to
 * `autotest` (ADR 0482) and forwards only the methods the pages actually call.
 * Both halves are checked on the source text, the same way the preload envelope
 * contract is: the live path is proved by the workbench check against a client.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..", "..");
const ipc = readFileSync(join(here, "..", "main", "ipc", "autotest-ipc.ts"), "utf8");
const protocol = readFileSync(join(repo, "packages", "shared", "src", "protocol.ts"), "utf8");
const preload = readFileSync(join(here, "..", "preload", "autotest.ts"), "utf8");

/** The methods the pipeline and knowledge pages call, and nothing else. */
const PAGE_METHODS = [
  "knowledge.documents.list",
  "knowledge.documents.stats",
  "knowledge.documents.importFromSpecs",
  "knowledge.documents.uploadBatch",
  "knowledge.documents.patch",
  "knowledge.documents.chunks",
  "knowledge.documents.delete",
  "knowledge.documents.deleteBatch",
  "knowledge.records.search",
  "knowledge.recipe.locators",
];

test("the keep-list is exactly the page's methods", () => {
  const block = ipc.match(
    /export const AUTOTEST_HOST_KNOWLEDGE_METHODS = new Set<string>\(\[([\s\S]*?)\]\);/,
  );
  assert.ok(block, "knowledge keep-list exists");
  const listed = [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(listed.sort(), [...PAGE_METHODS].sort());
  for (const method of listed) assert.ok(method.startsWith("knowledge."), method);
});

test("the scope is decided on the main side, never read from the page", () => {
  assert.match(ipc, /scope: "autotest", projectId/);
  assert.match(ipc, /\[autotest\] knowledge needs a projectId/);
  // A page that sends its own scope must not be able to override the fixed one:
  // the fixed value has to come last in the object literal.
  assert.match(ipc, /\{ \.\.\.incoming, scope: "autotest", projectId \}/);
});

test("the channel is its own name in the protocol and in the preload", () => {
  assert.match(protocol, /autotestKnowledgeCall: "pi-desktop\/autotest\/knowledge"/);
  assert.match(preload, /knowledge: "pi-desktop\/autotest\/knowledge"/);
  // It must not ride the open `knowledgeCall` channel, whose only guard is the
  // `knowledge.` prefix — that would hand the page every scope at once.
  assert.doesNotMatch(ipc, /IPC\.invoke\.knowledgeCall/);
});

/**
 * MCP resources on Pi's own control server (ADR 0430).
 *
 * The server used to answer `resources/list` with an empty array — a capability it
 * declared nothing about and could not serve. What an external client actually
 * wants from this installation is the thing only this installation has: its
 * sessions. These tests pin the URI contract, the rendering, and the bounds.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

// Same loader the other mcp-control tests use: this module imports siblings
// without extensions, which Node's resolver does not do on its own.
const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const source = await readFile(new URL("../electron/main/mcp-control.ts", import.meta.url), "utf8");
const {
  parseResourceUri,
  resourceUriFor,
  renderSessionResource,
  sessionResource,
} = await import("../electron/main/mcp-control.ts");

test("a session uri round-trips, including ids that need encoding", () => {
  for (const id of ["s-1", "a/b", "has space", "wéird:id"]) {
    const uri = resourceUriFor("session", id);
    assert.deepEqual(parseResourceUri(uri), { kind: "session", id });
  }
});

test("anything that is not a pi resource is refused, not guessed", () => {
  for (const uri of [
    "",
    "pi://",
    "pi://session/",
    "https://example.com/session/1",
    "pi://memory/1",
    "pi://session",
    null,
    42,
  ]) {
    assert.equal(parseResourceUri(uri), null, String(uri));
  }
});

test("a session renders as one bounded markdown document", () => {
  const text = renderSessionResource({
    id: "s-1",
    title: "Release plan",
    updatedAt: 1_800_000_000_000,
    messages: [
      { role: "user", parts: [{ text: "plan the release" }] },
      { role: "assistant", parts: [{ text: "here is the plan" }, { thinking: "..." }] },
      { role: "assistant", parts: [] },
    ],
  });
  assert.ok(text.startsWith("# Release plan"), text);
  assert.match(text, /session: s-1/);
  assert.match(text, /## user\n\nplan the release/);
  assert.match(text, /## assistant\n\nhere is the plan/);
  // A message with no text says so instead of vanishing.
  assert.match(text, /_\(no text\)_/);
});

test("an over-long session is trimmed from the front and says what it dropped", () => {
  const long = "x".repeat(500);
  const text = renderSessionResource(
    { id: "s", title: "t", messages: [{ role: "user", parts: [{ text: long }] }] },
    200,
  );
  assert.ok(text.length <= 260, String(text.length));
  assert.match(text, /earlier messages omitted/);
  // The tail is what survives: the newest message is the one a client needs.
  assert.ok(text.includes("x".repeat(100)));
});

test("the list entry names the session the way a client shows it", () => {
  assert.deepEqual(sessionResource({ id: "s-1", title: " Release plan " }), {
    uri: "pi://session/s-1",
    name: "Release plan",
    description: "Session transcript (Markdown), newest last.",
    mimeType: "text/markdown",
  });
  // An untitled session is still addressable.
  assert.equal(sessionResource({ id: "s-2" }).name, "s-2");
});

test("the server declares resources and serves both methods", () => {
  assert.match(source, /capabilities: \{ tools: \{ listChanged: false \}, resources: \{ listChanged: false \} \}/);
  assert.match(source, /if \(method === "resources\/list"\) \{/);
  assert.match(source, /if \(method === "resources\/read"\) \{/);
  // Bounded: the list and the body both have a ceiling.
  assert.match(source, /const MAX_RESOURCES = 50;/);
  assert.match(source, /const MAX_RESOURCE_CHARS = 64 \* 1024;/);
  // A broken listing degrades to empty rather than hiding the tools behind an error.
  assert.match(source, /A resource list that cannot be built is empty, not an error/);
});

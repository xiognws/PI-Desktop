/**
 * The workbench preload must hand the page a host payload, not the RACP
 * envelope.
 *
 * `main/ipc/register.ts` answers every invoke with `ok(data)` / `err(...)`, and
 * the renderer's own bridge (`src/lib/api.ts`) unwraps it before any page sees
 * it. The workbench preload used to hand it over verbatim, so `Home.vue` read
 * `data.projects` off `{ ok, data }`, saw `undefined`, and rendered "还没有项目"
 * over a projects directory that had rows in it — a created project never
 * appeared either, which reads as "creating a project fails".
 *
 * The unwrap has to stay inline in the preload (a sandboxed preload cannot
 * require a shared module), so the contract is checked on the source text, the
 * same way `preload-channel-literals.test.mjs` guards the channel strings. The
 * live path is proved by the workbench check against a running client.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "preload", "autotest.ts"), "utf8");

test("every page-side host call goes through the unwrapping helper", () => {
  assert.match(source, /function hostCall<T>\(/);
  assert.equal(
    (source.match(/hostCall<unknown>\(/g) || []).length,
    3,
    "read, write and knowledge all delegate",
  );
  assert.doesNotMatch(source, /read:[\s\S]*?ipcRenderer\.invoke\(/);
  assert.doesNotMatch(source, /write:[\s\S]*?ipcRenderer\.invoke\(/);
  assert.doesNotMatch(source, /knowledge: \(method: string[\s\S]*?ipcRenderer\.invoke\(/);
});

test("success returns the payload and refusal throws the host message", () => {
  assert.match(source, /if \(!result\.ok\) \{/);
  assert.match(source, /return result\.data as T;/);
  // A refusal has to look like the renderer's own `invoke` error, or a page
  // that catches one shape would silently ignore the other.
  assert.match(source, /result\.error\?\.message/);
});

test("a nested host envelope is peeled once more, never twice", () => {
  // The IPC boundary adds one envelope; a host answering with its own RACP
  // result adds a second. The page must see neither, and the peel has to stop
  // after one extra layer: a payload that merely carries an `ok` field is a
  // project, not an envelope.
  assert.match(source, /function isEnvelope\(value: unknown\): value is HostResult<unknown>/);
  assert.match(source, /if \(shape\.ok === true\) return "data" in shape;/);
  assert.match(source, /return peelHostEnvelope && isEnvelope\(payload\) \? peel<T>\(method, payload\) : payload;/);
});

test("knowledge keeps its own { ok, summary, data } envelope", () => {
  // Those methods answer the shape the engine's routes returned, and the pages
  // read `.data` off it. The extra peel therefore has to be off for that
  // channel only, or the pages would hold the bare payload and read undefined.
  assert.match(
    source,
    /hostCall<unknown>\(CHANNELS\.knowledge, method, params, \{ peelHostEnvelope: false \}\)/,
  );
  assert.match(source, /const \{ peelHostEnvelope = true \} = options;/);
});

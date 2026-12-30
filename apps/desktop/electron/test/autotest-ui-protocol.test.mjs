/**
 * The host-served workbench scheme (`autotest://app/…`), without Electron.
 *
 * The handler decides two things that must not drift: which file a URL maps to
 * (a typo'd asset is a 404, a route is `index.html`) and that `/api/` is gone:
 * there is no resident engine to forward to (ADR 0413 step D6), so a stale call
 * answers 410 instead of reaching another origin. Verified without Electron.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));

const {
  AUTOTEST_UI_URL,
  AUTOTEST_UI_SCHEME_PRIVILEGES,
  createUiRequestHandler,
  isAutotestUiUrl,
  mimeForFile,
  resolveUiAsset,
} = await import("../autotest/ui-protocol.ts");

function withRoot(files) {
  const root = mkdtempSync(join(tmpdir(), "autotest-ui-protocol-"));
  for (const [name, body] of Object.entries(files)) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
  return root;
}

test("the scheme is reserved as a standard, secure, fetchable origin", () => {
  assert.equal(AUTOTEST_UI_URL, "autotest://app/");
  assert.equal(AUTOTEST_UI_SCHEME_PRIVILEGES.scheme, "autotest");
  assert.equal(AUTOTEST_UI_SCHEME_PRIVILEGES.privileges.standard, true);
  assert.equal(AUTOTEST_UI_SCHEME_PRIVILEGES.privileges.secure, true);
  assert.equal(AUTOTEST_UI_SCHEME_PRIVILEGES.privileges.supportFetchAPI, true);
  // No CORS privileges: another renderer context must not be able to read these.
  assert.equal(AUTOTEST_UI_SCHEME_PRIVILEGES.privileges.corsEnabled, undefined);
});

test("isAutotestUiUrl accepts only the workbench origin", () => {
  assert.equal(isAutotestUiUrl("autotest://app/"), true);
  assert.equal(isAutotestUiUrl("autotest://app/project/p1/pipeline?tab=1"), true);
  assert.equal(isAutotestUiUrl("autotest://other/"), false);
  assert.equal(isAutotestUiUrl("autotest://app:8080/"), false);
  assert.equal(isAutotestUiUrl("http://127.0.0.1:4012/"), false);
  assert.equal(isAutotestUiUrl("file:///C:/ui/index.html"), false);
  assert.equal(isAutotestUiUrl("not a url"), false);
});

test("resolveUiAsset: routes fall back to index.html, assets do not", () => {
  const root = withRoot({
    "index.html": "<!doctype html>",
    "assets/app-abc123.js": "console.log(1)",
    "favicon.svg": "<svg/>",
  });
  try {
    assert.deepEqual(resolveUiAsset(root, "/"), { kind: "index" });
    assert.deepEqual(resolveUiAsset(root, "/project/p1/pipeline"), { kind: "index" });
    assert.deepEqual(resolveUiAsset(root, "/bugs"), { kind: "index" });
    const asset = resolveUiAsset(root, "/assets/app-abc123.js");
    assert.equal(asset.kind, "file");
    assert.equal(asset.file, join(root, "assets", "app-abc123.js"));
    // A missing asset is a 404, never the SPA shell.
    assert.deepEqual(resolveUiAsset(root, "/assets/app-old.js"), { kind: "missing" });
    assert.deepEqual(resolveUiAsset(root, "/favicon.ico"), { kind: "missing" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveUiAsset refuses anything that escapes the root", () => {
  const root = withRoot({ "index.html": "x", "assets/app.js": "y" });
  try {
    for (const path of [
      "/../secret.txt",
      "/assets/../../secret.txt",
      "/assets/..%2f..%2fsecret.txt",
      "/assets/%5c..%5csecret.txt",
      "/a\\b.js",
      "/assets/%00.js",
      "/%E0%A4%A", // invalid percent-encoding
    ]) {
      assert.deepEqual(resolveUiAsset(root, path), { kind: "missing" }, path);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mimeForFile knows the bundle's file types", () => {
  assert.equal(mimeForFile("/x/index.html"), "text/html; charset=utf-8");
  assert.equal(mimeForFile("/x/assets/index.js"), "text/javascript; charset=utf-8");
  assert.equal(mimeForFile("/x/assets/index.css"), "text/css; charset=utf-8");
  assert.equal(mimeForFile("/x/favicon.svg"), "image/svg+xml");
  assert.equal(mimeForFile("/x/font.woff2"), "font/woff2");
  assert.equal(mimeForFile("/x/unknown.bin"), "application/octet-stream");
});

test("static requests serve the file, hash assets are immutable, routes are the shell", async () => {
  const root = withRoot({
    "index.html": "<!doctype html><div id=app></div>",
    "assets/app-abc123.js": "export {}",
  });
  const handle = createUiRequestHandler({
    resolveRoot: () => root,
    resolveApiBase: () => "http://127.0.0.1:4012",
    fetchImpl: async () => {
      throw new Error("static requests must not reach the engine");
    },
  });
  try {
    const index = await handle(new Request("autotest://app/"));
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-type"), /text\/html/);
    assert.equal(index.headers.get("cache-control"), "no-cache");
    assert.match(await index.text(), /id=app/);

    const route = await handle(new Request("autotest://app/project/p1/pipeline"));
    assert.equal(route.status, 200);
    assert.match(await route.text(), /id=app/);

    const asset = await handle(new Request("autotest://app/assets/app-abc123.js"));
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("content-type"), /javascript/);
    assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable");

    const missing = await handle(new Request("autotest://app/assets/nope.js"));
    assert.equal(missing.status, 404);

    const write = await handle(new Request("autotest://app/", { method: "POST" }));
    assert.equal(write.status, 405);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a bundle that cannot be located answers 503, not a blank page", async () => {
  const handle = createUiRequestHandler({
    resolveRoot: () => null,
    resolveApiBase: () => "http://127.0.0.1:4012",
  });
  const response = await handle(new Request("autotest://app/"));
  assert.equal(response.status, 503);
});

test("another origin on the same scheme is refused", async () => {
  const handle = createUiRequestHandler({
    resolveRoot: () => null,
    resolveApiBase: () => "http://127.0.0.1:4012",
  });
  const response = await handle(new Request("autotest://other/api/projects"));
  assert.equal(response.status, 404);
});

test("/api is gone: no upstream is contacted, the page uses host IPC", async () => {
  let contacted = false;
  const handle = createUiRequestHandler({
    resolveRoot: () => null,
    fetchImpl: async () => {
      contacted = true;
      throw new Error("no fetch should happen");
    },
  });
  for (const path of ["/api/projects", "/api/health", "/api"]) {
    const response = await handle(new Request(`autotest://app${path}`, { method: "POST" }));
    assert.equal(response.status, 410, path);
    assert.deepEqual(await response.json(), { error: "the workbench talks to the host process" });
  }
  assert.equal(contacted, false);
});

test("no /api forwarder is left in the scheme handler", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(join(here, "..", "autotest", "ui-protocol.ts"), "utf8");
  assert.equal(/resolveApiBase/.test(source), false);
  assert.equal(/fetchImpl/.test(source), false);
});

test("the host registers the autotest scheme as privileged before ready", async () => {
  // The privileges above are inert unless the one registration call lists the
  // scheme: without it `autotest://` stays a non-special scheme, its origin is
  // `null`, and the workbench document renders blank.
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(join(here, "..", "main", "plugin-schemes.ts"), "utf8");
  const registration = source.match(/registerSchemesAsPrivileged\(\[([\s\S]*?)\]\)/);
  assert.ok(registration, "the privileged schemes are registered in one call");
  // Membership, not order: every protocol module owns its privileges and any of
  // them may be inserted before the autotest scheme without unprivileging it.
  const listed = registration[1].split(",").map((entry) => entry.trim()).filter(Boolean);
  for (const scheme of [
    "AUTOTEST_UI_SCHEME_PRIVILEGES",
    "PLUGIN_ASSET_SCHEME_PRIVILEGES",
    "PLUGIN_RENDERER_SCHEME_PRIVILEGES",
    "GEN_UI_SCHEME_PRIVILEGES",
  ]) {
    assert.ok(listed.includes(scheme), `${scheme} must be registered as privileged`);
  }
});

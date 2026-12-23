/**
 * The in-app bridge's own profile directory.
 *
 * The bundled bridge and the standalone `community.workbuddy-connect` plugin run
 * the same code, report the same `service` and keep the same files. Sharing a
 * directory therefore means sharing one rotating WorkBuddy credential: a refresh
 * token is single-use, so whichever bridge refreshes second presents a token the
 * upstream has already retired and is signed out with no way back except a fresh
 * login. That is the risk these tests pin — a directory of our own, and a
 * first-run carry-over that does not destroy the plugin's copy.
 *
 * Every directory here is under `mkdtemp`; no real home directory is read or
 * written.
 */
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import test from "node:test";

const { inAppProviderDataDir, legacyProviderDataDir, migrateLegacyProviderState, readOrCreateApiKey } =
  await import("../electron/main/providers/gateway-process.ts");

function silence() {
  const lines = [];
  return {
    lines,
    log: (level, message, data) => lines.push({ level, message, data }),
  };
}

async function scratch() {
  return await mkdtemp(join(tmpdir(), "pi-workbuddy-data-"));
}

/** Run `body` with `PI_WORKBUDDY_HOME` set, and always put it back. */
async function withHome(value, body) {
  const previous = process.env.PI_WORKBUDDY_HOME;
  if (value === undefined) delete process.env.PI_WORKBUDDY_HOME;
  else process.env.PI_WORKBUDDY_HOME = value;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env.PI_WORKBUDDY_HOME;
    else process.env.PI_WORKBUDDY_HOME = previous;
  }
}

test("the default directory is a subdirectory of the plugin's, not the plugin's own", async () => {
  await withHome(undefined, async () => {
    const dir = inAppProviderDataDir();
    assert.equal(legacyProviderDataDir(), join(homedir(), ".pi-workbuddy-connect"));
    assert.notEqual(dir, legacyProviderDataDir(), "sharing the directory shares the rotating token");
    assert.equal(dir, join(legacyProviderDataDir(), "in-app"));
  });
});

test("an absolute override wins, so a test or a packaged run can point elsewhere", async () => {
  const dir = await scratch();
  try {
    await withHome(dir, async () => {
      assert.equal(inAppProviderDataDir(), dir);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a relative override is ignored, because the gateway resolves it against another cwd", async () => {
  await withHome("workbuddy-state", async () => {
    assert.equal(inAppProviderDataDir(), join(homedir(), ".pi-workbuddy-connect", "in-app"));
  });
  await withHome("   ", async () => {
    assert.equal(inAppProviderDataDir(), join(homedir(), ".pi-workbuddy-connect", "in-app"));
  });
});

test("the first run carries the saved state over without touching the plugin's copy", async () => {
  const root = await scratch();
  const legacy = join(root, "shared");
  const data = join(root, "in-app");
  try {
    await mkdir(legacy, { recursive: true });
    const key = "a".repeat(64);
    await writeFile(join(legacy, "local-api-key"), `${key}\n`);
    await writeFile(join(legacy, ".workbuddy-auth.json"), JSON.stringify({ accessToken: "old" }));
    await writeFile(join(legacy, ".workbuddy-catalog.json"), JSON.stringify({ models: [] }));
    // Plugin-only state must not be dragged along.
    await writeFile(join(legacy, "dashboard-settings.json"), "{}");

    const { lines, log } = silence();
    const carried = await migrateLegacyProviderState(log, data, legacy);

    assert.deepEqual(
      carried.sort(),
      [".workbuddy-auth.json", ".workbuddy-catalog.json", "local-api-key"].sort(),
    );
    // The provider row already stored this key as its secret; a new one would 401
    // every saved entry.
    assert.equal((await readFile(join(data, "local-api-key"), "utf8")).trim(), key);
    assert.equal(
      JSON.parse(await readFile(join(data, ".workbuddy-auth.json"), "utf8")).accessToken,
      "old",
    );
    assert.deepEqual(await readdir(data), carried.sort());

    // Left in place: a move would sign out an installation this change never
    // meant to touch.
    assert.equal((await readFile(join(legacy, "local-api-key"), "utf8")).trim(), key);
    assert.equal((await readFile(join(legacy, "dashboard-settings.json"), "utf8")), "{}");

    assert.equal(lines.length, 1);
    assert.equal(lines[0].level, "info");
    assert.match(lines[0].message, /carried saved state/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a later run never overwrites what this app has already saved", async () => {
  const root = await scratch();
  const legacy = join(root, "shared");
  const data = join(root, "in-app");
  try {
    await mkdir(legacy, { recursive: true });
    await mkdir(data, { recursive: true });
    await writeFile(join(legacy, ".workbuddy-auth.json"), JSON.stringify({ accessToken: "plugin" }));
    await writeFile(join(data, ".workbuddy-auth.json"), JSON.stringify({ accessToken: "ours" }));

    const { lines, log } = silence();
    const carried = await migrateLegacyProviderState(log, data, legacy);

    assert.deepEqual(carried, [], "nothing to carry: the destination is already populated");
    assert.equal(
      JSON.parse(await readFile(join(data, ".workbuddy-auth.json"), "utf8")).accessToken,
      "ours",
    );
    assert.equal(lines.length, 0, "a steady-state run stays silent");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an empty file is carried over, so a torn write is repaired rather than trusted", async () => {
  const root = await scratch();
  const legacy = join(root, "shared");
  const data = join(root, "in-app");
  try {
    await mkdir(legacy, { recursive: true });
    await mkdir(data, { recursive: true });
    await writeFile(join(legacy, ".workbuddy-auth.json"), JSON.stringify({ accessToken: "real" }));
    // A zero-byte destination is what an interrupted first run leaves behind.
    await writeFile(join(data, ".workbuddy-auth.json"), "");

    const { log } = silence();
    const carried = await migrateLegacyProviderState(log, data, legacy);

    assert.deepEqual(carried, [".workbuddy-auth.json"]);
    assert.equal(
      JSON.parse(await readFile(join(data, ".workbuddy-auth.json"), "utf8")).accessToken,
      "real",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a first run with nothing to carry stays silent", async () => {
  const root = await scratch();
  try {
    const { lines, log } = silence();
    const carried = await migrateLegacyProviderState(log, join(root, "in-app"), join(root, "shared"));
    assert.deepEqual(carried, []);
    assert.equal(lines.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pointing both directories at one place is a no-op, not a self-copy", async () => {
  const root = await scratch();
  try {
    await writeFile(join(root, "local-api-key"), "x".repeat(64));
    const { lines, log } = silence();
    const carried = await migrateLegacyProviderState(log, root, root);
    assert.deepEqual(carried, []);
    assert.equal(lines.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the loopback key is generated in the directory the gateway is told about", async () => {
  const root = await scratch();
  try {
    const provider = { id: "workbuddy" };
    const key = await readOrCreateApiKey(provider, root);
    assert.equal(key.length, 64);
    assert.equal((await readFile(join(root, "local-api-key"), "utf8")).trim(), key);
    // The same file answers the second call: a rotated key would lock the stored
    // provider secret out.
    assert.equal(await readOrCreateApiKey(provider, root), key);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * The bridge's own route to WorkBuddy's Electron payload.
 *
 * WorkBuddy 5.12 ships a small launcher at the install root and keeps the
 * Electron app in `versions\<version>\WorkBuddy-app.exe`. The launcher accepts
 * `-e <script>`, ignores it, prints `activation-log launch ...` and exits 0, so
 * spawning it produced a non-JSON "payload" that the bridge reported as an
 * unusable at-rest key — every request then answered 401 `not_signed_in`, which
 * reads as an expired sign-in the user cannot fix.
 *
 * Two rules come out of that and are pinned here against real files:
 *
 * - a configured path that is a launcher is never spawned when a payload can be
 *   found, next to it or through the plugin's own discovery;
 * - a launcher that cannot be replaced is reported as a launcher, not as a
 *   broken credential.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const core = require("../resources/in-app-providers/workbuddy/core.cjs");

const VARIANT = core.WORKBUDDY_VARIANTS[0];
/** A well-formed at-rest payload; the value is irrelevant, its shape is not. */
const SECRET = Buffer.alloc(32, 7).toString("base64");
const PAYLOAD = JSON.stringify({ version: 1, atRestSecretKey: SECRET });

/** The key id a payload implies, i.e. what an envelope would name. */
function keyIdFor(secret) {
  const key = createHash("sha256").update(secret, "utf8").digest();
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/** The protector key a payload implies. */
function protectorKeyFor(secret) {
  return createHash("sha256").update(secret, "utf8").digest();
}

/**
 * A scratch install: a launcher at the root and, when asked for, the payload a
 * 5.12 install keeps one directory deeper.
 */
function installLayout({ versioned = true, version = "5.12.3" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-payload-"));
  const launcher = join(root, "WorkBuddy.exe");
  writeFileSync(launcher, "");
  let payload;
  if (versioned) {
    const payloadRoot = join(root, "versions", version);
    mkdirSync(join(payloadRoot, "resources"), { recursive: true });
    writeFileSync(join(payloadRoot, "WorkBuddy-app.exe"), "");
    writeFileSync(join(payloadRoot, "resources", "app.asar"), "");
    writeFileSync(join(payloadRoot, "version"), "37.10.3-43");
    payload = join(payloadRoot, "WorkBuddy-app.exe");
  }
  return { root, launcher, payload };
}

/** A bare executable that is not an install root at all. */
function strayLauncher() {
  const dir = mkdtempSync(join(tmpdir(), "workbuddy-stray-"));
  const launcher = join(dir, "WorkBuddy.exe");
  writeFileSync(launcher, "");
  return { dir, launcher };
}

/** `reg.exe query ... /s` output naming one WorkBuddy install. */
function uninstallRecords(installRoot) {
  return [
    "HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WB",
    "    DisplayName    REG_SZ    WorkBuddy 5.12.3",
    `    InstallLocation    REG_SZ    ${installRoot}`,
    `    DisplayIcon    REG_SZ    ${join(installRoot, "WorkBuddy.exe")},0`,
  ].join("\r\n");
}

/**
 * `reg.exe query ... /s` output for the `workbuddy` deep link handler.
 *
 * Registers the default value under both spellings Windows uses for it; the
 * record has no key line of its own, which is what a query starting at the
 * command key prints.
 */
function protocolRecord(installRoot, { style = "default" } = {}) {
  const name = style === "at" ? "@" : "(Default)";
  return [
    "HKEY_CURRENT_USER\\Software\\Classes\\workbuddy\\shell\\open\\command",
    `    ${name}    REG_SZ    "${join(installRoot, "WorkBuddy.exe")}" "%1"`,
  ].join("\r\n");
}

/** A 5.11 install: the Electron app itself at the install root. */
function flatInstall() {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-flat-"));
  mkdirSync(join(root, "resources"), { recursive: true });
  writeFileSync(join(root, "resources", "app.asar"), "");
  writeFileSync(join(root, "version"), "37.10.3-43");
  writeFileSync(join(root, "WorkBuddy.exe"), "");
  return { root, launcher: join(root, "WorkBuddy.exe") };
}

/**
 * A key provider wired to a scratch tree, a fake registry and a fake spawn.
 *
 * `installRoot` answers the uninstall records and `protocolRoot` answers the
 * `workbuddy` deep link handler, the two sources discovery has.
 */
function provider({ configured, installRoot, protocolRoot, protocolStyle, spawned = [] }) {
  return core.atRestKeyProviderFor(VARIANT, {
    platform: "win32",
    discovery: "windows-workbuddy",
    electronPath: configured,
    // Never let a real per-user install answer: the probe order must be ours.
    defaultElectronPath: join(configured ?? process.cwd(), "..", "nowhere", "WorkBuddy.exe"),
    windowsTools: {
      queryUninstallRoot: async (root) => {
        if (root.includes("\\Classes\\workbuddy\\")) {
          return protocolRoot === undefined ? "" : protocolRecord(protocolRoot, { style: protocolStyle });
        }
        return installRoot === undefined ? "" : uninstallRecords(installRoot);
      },
    },
    spawnHelper: async (electronPath) => {
      spawned.push(electronPath);
      return PAYLOAD;
    },
  });
}

test("a configured launcher resolves to the versioned payload beside it", async () => {
  const tree = installLayout();
  try {
    const spawned = [];
    const keys = provider({ configured: tree.launcher, installRoot: undefined, spawned });
    const key = await keys.protectorKeyFor([keyIdFor(SECRET)]);
    assert.deepEqual(spawned, [tree.payload], "the payload must be spawned, never the launcher");
    assert.deepEqual(key, protectorKeyFor(SECRET));
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
});

test("discovery answers when the configured path is a launcher with no payload of its own", async () => {
  const tree = installLayout();
  const stray = strayLauncher();
  try {
    const spawned = [];
    const keys = provider({ configured: stray.launcher, installRoot: tree.root, spawned });
    await keys.protectorKeyFor([keyIdFor(SECRET)]);
    assert.deepEqual(spawned, [tree.payload], "discovery must find the payload, not the launcher");
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
    rmSync(stray.dir, { recursive: true, force: true });
  }
});

test("a launcher that cannot be replaced is reported as a launcher", async () => {
  const tree = installLayout({ versioned: false });
  const stray = strayLauncher();
  try {
    const spawned = [];
    const keys = provider({ configured: stray.launcher, installRoot: tree.root, spawned });
    await assert.rejects(
      () => keys.protectorKeyFor([keyIdFor(SECRET)]),
      (error) => {
        assert.equal(error.reasonCode, "electron-path-invalid");
        assert.match(error.message, /is not the app's Electron payload/u);
        assert.match(error.message, /launcher/u);
        return true;
      },
      "the failure must name the launcher instead of reading as a credential problem",
    );
    assert.deepEqual(spawned, [], "a launcher must never be spawned");
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
    rmSync(stray.dir, { recursive: true, force: true });
  }
});

test("the newest version directory is the payload that runs", async () => {
  const tree = installLayout({ version: "5.11.3" });
  try {
    const newer = join(tree.root, "versions", "5.12.3");
    mkdirSync(join(newer, "resources"), { recursive: true });
    writeFileSync(join(newer, "WorkBuddy-app.exe"), "");
    writeFileSync(join(newer, "resources", "app.asar"), "");
    const spawned = [];
    const keys = provider({ configured: tree.launcher, installRoot: undefined, spawned });
    await keys.protectorKeyFor([keyIdFor(SECRET)]);
    assert.deepEqual(spawned, [join(newer, "WorkBuddy-app.exe")]);
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
});

test("the deep link registration answers for an install no uninstall record names", async () => {
  // The 5.12.3 report: the app lives on D:, the per-user uninstall record was
  // replaced by a per-machine one the probe cannot read, and only the protocol
  // handler still points at the root an upgrade moved.
  const tree = installLayout();
  try {
    const spawned = [];
    const keys = provider({ configured: undefined, installRoot: undefined, protocolRoot: tree.root, spawned });
    await keys.protectorKeyFor([keyIdFor(SECRET)]);
    assert.deepEqual(spawned, [tree.payload], "the protocol record must lead discovery to the payload");
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
});

test("the `@` spelling of the deep link default answers too", async () => {
  const tree = installLayout();
  try {
    const spawned = [];
    const keys = provider({ configured: undefined, installRoot: undefined, protocolRoot: tree.root, protocolStyle: "at", spawned });
    await keys.protectorKeyFor([keyIdFor(SECRET)]);
    assert.deepEqual(spawned, [tree.payload]);
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
});

test("an uninstall record alone answers through InstallLocation", async () => {
  // Before 5.12 the record's DisplayIcon was the Electron app itself; a 5.12
  // record points at the launcher, so the install folder has to be read.
  const tree = installLayout();
  try {
    const spawned = [];
    const keys = provider({ configured: undefined, installRoot: tree.root, spawned });
    await keys.protectorKeyFor([keyIdFor(SECRET)]);
    assert.deepEqual(spawned, [tree.payload]);
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
});

test("a pre-5.12 flat install still runs its own executable", async () => {
  const tree = flatInstall();
  try {
    const spawned = [];
    const keys = provider({ configured: undefined, installRoot: tree.root, protocolRoot: tree.root, spawned });
    await keys.protectorKeyFor([keyIdFor(SECRET)]);
    assert.deepEqual(spawned, [tree.launcher], "the old layout puts the Electron payload at the root");
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
});

test("one install root that also holds a launcher is one application, not two", async () => {
  // An upgrade leaves the 5.11 tree beside the 5.12 one, so a single root can
  // report the launcher and two payloads. Counting those as separate installs
  // would fail the app as ambiguous exactly after an upgrade.
  const tree = installLayout();
  try {
    const older = join(tree.root, "versions", "5.11.3");
    mkdirSync(join(older, "resources"), { recursive: true });
    writeFileSync(join(older, "WorkBuddy-app.exe"), "");
    writeFileSync(join(older, "resources", "app.asar"), "");
    const spawned = [];
    const keys = provider({ configured: tree.launcher, installRoot: tree.root, protocolRoot: tree.root, spawned });
    await keys.protectorKeyFor([keyIdFor(SECRET)]);
    assert.deepEqual(spawned, [tree.payload], "the newest payload of the one install must run");
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
});

test("two install roots stay ambiguous", async () => {
  const first = installLayout({ version: "5.12.3" });
  const second = installLayout({ version: "5.12.3" });
  try {
    const spawned = [];
    const keys = provider({ configured: undefined, installRoot: second.root, protocolRoot: first.root, spawned });
    await assert.rejects(
      () => keys.protectorKeyFor([keyIdFor(SECRET)]),
      (error) => {
        assert.equal(error.reasonCode, "electron-binary-ambiguous");
        return true;
      },
      "two genuinely different roots must still be reported, not silently picked",
    );
    assert.deepEqual(spawned, []);
  } finally {
    rmSync(first.root, { recursive: true, force: true });
    rmSync(second.root, { recursive: true, force: true });
  }
});

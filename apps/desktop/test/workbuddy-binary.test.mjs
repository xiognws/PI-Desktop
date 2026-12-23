/**
 * WorkBuddy desktop-app resolution.
 *
 * The bridge that reads WorkBuddy's stored credential can only decrypt it by
 * running the desktop app's own Electron binary, and it looks for that app in
 * `%LOCALAPPDATA%\Programs\WorkBuddy` plus uninstall records whose candidate
 * still looks like a complete Electron bundle. An install on another drive
 * therefore answered 401 `not_signed_in` with a perfectly valid credential, so
 * we resolve the path ourselves and hand it over as `WORKBUDDY_ELECTRON_BIN`.
 *
 * Every branch is driven here by a fake filesystem and a fake uninstall
 * registry: no real path is probed, no `reg.exe` is spawned.
 *
 * A path that exists is not automatically the payload. Since WorkBuddy 5.12 the
 * install root holds a small launcher (`WorkBuddy.exe`, no `resources\app.asar`)
 * that accepts `-e`, ignores it, prints its own `activation-log launch ...` line
 * and exits 0, while the Electron app sits in
 * `versions\<version>\WorkBuddy-app.exe`. Handing the launcher over turned every
 * credential read into "unusable at-rest payload" — a sign-in error the user
 * could not fix. A candidate is therefore accepted only when
 * `resources\app.asar` sits beside it, and the versioned layout is searched
 * newest first.
 */
import assert from "node:assert/strict";
import { join, sep } from "node:path";

import test from "node:test";

const { resolveWorkBuddyElectronBinary, resolveWorkBuddyElectronBinaryDetailed, WORKBUDDY_ELECTRON_BIN_ENV } =
  await import("../electron/main/providers/workbuddy/binary.ts");
const { gatewayEnvironment } = await import("../electron/main/providers/gateway-process.ts");
const { IN_APP_PROVIDERS } = await import("../electron/main/providers/types.ts");

const WORKBUDDY = IN_APP_PROVIDERS.find((provider) => provider.product === "workbuddy");
/** Any in-app product that is not WorkBuddy; only `product` is consulted. */
const OTHER = { ...WORKBUDDY, id: "other-product", product: "other-product" };

/**
 * A probe whose filesystem contains exactly the listed files and whose
 * `versions\` folders hold exactly the listed version names.
 */
function probe(paths, { env = {}, platform = "win32", installLocations = [], versions = {} } = {}) {
  const probed = [];
  return {
    probed,
    options: {
      env,
      platform,
      exists: (candidate) => {
        probed.push(candidate);
        return paths.includes(candidate);
      },
      readDirectory: (directory) => versions[directory] ?? [],
      readInstallLocations: async () => installLocations,
    },
  };
}

/** The files that make `root` a complete Electron payload. */
function payloadFiles(root, exe = "WorkBuddy.exe") {
  return [join(root, exe), join(root, "resources", "app.asar"), join(root, "version")];
}

const LOCAL_ROOT = "C:\\Users\\me\\AppData\\Local\\Programs\\WorkBuddy";
const LOCAL_APP = join(LOCAL_ROOT, "WorkBuddy.exe");

test("an explicit WORKBUDDY_ELECTRON_BIN wins without probing anything", async () => {
  const configured = "E:\\Custom\\WorkBuddy\\WorkBuddy.exe";
  const { probed, options } = probe(payloadFiles(LOCAL_ROOT), {
    env: { [WORKBUDDY_ELECTRON_BIN_ENV]: configured, LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
  });
  assert.equal(await resolveWorkBuddyElectronBinary(options), configured);
  assert.deepEqual(probed, [], "no path should be touched when the user named the binary");
});

test("a blank WORKBUDDY_ELECTRON_BIN still probes, so an empty override cannot break sign-in", async () => {
  const { options } = probe(payloadFiles(LOCAL_ROOT), {
    env: { [WORKBUDDY_ELECTRON_BIN_ENV]: "   ", LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
  });
  assert.equal(await resolveWorkBuddyElectronBinary(options), LOCAL_APP);
});

test("a per-user install under LOCALAPPDATA is found", async () => {
  const { options } = probe(payloadFiles(LOCAL_ROOT), { env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" } });
  assert.equal(await resolveWorkBuddyElectronBinary(options), LOCAL_APP);
});

test("a machine-wide install under PROGRAMFILES is found", async () => {
  const root = "C:\\Program Files\\WorkBuddy";
  const { options } = probe(payloadFiles(root), { env: { PROGRAMFILES: "C:\\Program Files" } });
  assert.equal(await resolveWorkBuddyElectronBinary(options), join(root, "WorkBuddy.exe"));
});

test("an install recorded only in the uninstall registry is found", async () => {
  const root = "D:\\Program Files\\WorkBuddy";
  const { options } = probe(payloadFiles(root), { env: {}, installLocations: [root] });
  assert.equal(await resolveWorkBuddyElectronBinary(options), join(root, "WorkBuddy.exe"));
});

test("a registry location that no longer exists is skipped", async () => {
  const { options } = probe([], { env: {}, installLocations: ["D:\\Program Files\\WorkBuddy"] });
  assert.equal(await resolveWorkBuddyElectronBinary(options), undefined);
});

test("an install on another drive is found by the drive sweep", async () => {
  const root = "D:\\Program Files\\WorkBuddy";
  const exe = join(root, "WorkBuddy.exe");
  const { probed, options } = probe(payloadFiles(root), { env: {} });
  assert.equal(await resolveWorkBuddyElectronBinary(options), exe);
  assert.ok(probed.includes(exe), "the drive sweep must actually be exercised");
});

test("nothing installed resolves to undefined instead of guessing", async () => {
  const { options } = probe([], { env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" } });
  assert.equal(await resolveWorkBuddyElectronBinary(options), undefined);
});

test("a 5.12 install resolves the versioned payload, not the launcher beside it", async () => {
  const root = "D:\\Program Files\\WorkBuddy";
  const versionsRoot = join(root, "versions");
  const payloadRoot = join(versionsRoot, "5.12.3");
  const { options } = probe(
    [join(root, "WorkBuddy.exe"), ...payloadFiles(payloadRoot, "WorkBuddy-app.exe")],
    { env: {}, versions: { [versionsRoot]: ["5.12.3"] } },
  );
  assert.equal(await resolveWorkBuddyElectronBinary(options), join(payloadRoot, "WorkBuddy-app.exe"));
});

test("a launcher with no payload beside it is never handed over", async () => {
  const root = "D:\\Program Files\\WorkBuddy";
  const { options } = probe([join(root, "WorkBuddy.exe")], { env: {} });
  assert.equal(
    await resolveWorkBuddyElectronBinary(options),
    undefined,
    "an existing launcher must not pass for the app's Electron payload",
  );
});

test("the newest version directory wins when two payloads are installed", async () => {
  const root = "D:\\Program Files\\WorkBuddy";
  const versionsRoot = join(root, "versions");
  const older = join(versionsRoot, "5.11.3");
  const newer = join(versionsRoot, "5.12.3");
  const { options } = probe(
    [
      join(root, "WorkBuddy.exe"),
      ...payloadFiles(older, "WorkBuddy-app.exe"),
      ...payloadFiles(newer, "WorkBuddy-app.exe"),
    ],
    { env: {}, versions: { [versionsRoot]: ["5.11.3", "5.12.3"] } },
  );
  assert.equal(await resolveWorkBuddyElectronBinary(options), join(newer, "WorkBuddy-app.exe"));
});

test("a versioned payload recorded by the uninstall registry is found", async () => {
  const root = "D:\\Program Files\\WorkBuddy";
  const versionsRoot = join(root, "versions");
  const payloadRoot = join(versionsRoot, "5.12.3");
  const { options } = probe(payloadFiles(payloadRoot, "WorkBuddy-app.exe"), {
    env: {},
    installLocations: [root],
    versions: { [versionsRoot]: ["5.12.3"] },
  });
  assert.equal(await resolveWorkBuddyElectronBinary(options), join(payloadRoot, "WorkBuddy-app.exe"));
});

test("a 5.12 install on another drive resolves after an upgrade moved it there", async () => {
  // The 5.12.3 report: the app was moved to D: during an upgrade, so no
  // per-user folder and no uninstall record names the root that now holds it.
  // The drive sweep and the deep link registration are what still answer.
  const root = ["D:", "Program Files", "WorkBuddy"].join(sep);
  const versionsRoot = join(root, "versions");
  const payloadRoot = join(versionsRoot, "5.12.3");
  const { options } = probe(
    [join(root, "WorkBuddy.exe"), ...payloadFiles(payloadRoot, "WorkBuddy-app.exe")],
    { env: {}, versions: { [versionsRoot]: ["5.12.3"] } },
  );
  assert.equal(await resolveWorkBuddyElectronBinary(options), join(payloadRoot, "WorkBuddy-app.exe"));
});

test("a pre-5.12 flat install recorded in the registry still resolves", async () => {
  const root = "D:\Program Files\WorkBuddy";
  const { options } = probe(payloadFiles(root), { env: {}, installLocations: [root] });
  assert.equal(
    await resolveWorkBuddyElectronBinary(options),
    join(root, "WorkBuddy.exe"),
    "the older layout keeps the Electron app at the install root",
  );
});

test("a non-Windows platform is left to the bridge's own discovery", async () => {
  const { probed, options } = probe(payloadFiles(LOCAL_ROOT), { env: {}, platform: "darwin" });
  assert.equal(await resolveWorkBuddyElectronBinary(options), undefined);
  assert.deepEqual(probed, []);
});

test("a miss says whether the filesystem was consulted at all", async () => {
  const { options } = probe([], { env: {} });
  assert.deepEqual(
    await resolveWorkBuddyElectronBinaryDetailed(options),
    { binary: undefined, searched: "complete" },
    "a miss after real probing is a complete search, not an untouched one",
  );
});

test("a miss on a platform we do not search names the untouched end", async () => {
  const { probed, options } = probe(payloadFiles(LOCAL_ROOT), { env: {}, platform: "darwin" });
  assert.equal((await resolveWorkBuddyElectronBinaryDetailed(options)).searched, "environment");
  assert.deepEqual(probed, []);
});

test("a resolved binary carries no search verdict", async () => {
  const { options } = probe(payloadFiles(LOCAL_ROOT), { env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" } });
  assert.deepEqual(await resolveWorkBuddyElectronBinaryDetailed(options), { binary: LOCAL_APP });
});

test("gatewayEnvironment injects the resolved binary for the WorkBuddy gateway", async () => {
  const resolved = "D:\\Program Files\\WorkBuddy\\WorkBuddy.exe";
  const levels = [];
  const { env, credential } = await gatewayEnvironment(
    WORKBUDDY,
    (level) => levels.push(level),
    async () => resolved,
  );
  assert.equal(env[WORKBUDDY_ELECTRON_BIN_ENV], resolved);
  assert.deepEqual(levels, ["info"]);
  // The same resolution is what the settings card needs to explain an empty model
  // list, so it has to leave this function rather than only reach the log.
  assert.deepEqual(credential, { desktopApp: "found", path: resolved });
});

test("gatewayEnvironment reports a missing app once, without failing the start", async () => {
  const levels = [];
  // An injected resolver has no search to describe, so the verdict says only what
  // it knows: the app is missing.
  const { env, credential } = await gatewayEnvironment(
    WORKBUDDY,
    (level) => levels.push(level),
    async () => undefined,
  );
  assert.equal(env[WORKBUDDY_ELECTRON_BIN_ENV], undefined);
  assert.deepEqual(levels, ["warn"]);
  assert.deepEqual(credential, { desktopApp: "missing", searched: "complete" });
});

test("gatewayEnvironment logs how far the search reached when the app is missing", async (t) => {
  if (process.env.WORKBUDDY_ELECTRON_BIN?.trim()) {
    t.skip("an explicit override is left untouched, so nothing would be logged");
    return;
  }
  // Scripted to end where a developer machine usually does not: no WorkBuddy in
  // any folder, and one recorded install root that holds nothing. The gateway
  // takes the real resolver by default, and that resolver falls back to the
  // registry, so the registry is what has to answer "nothing".
  const entries = [];
  await gatewayEnvironment(WORKBUDDY, (level, message, data) => entries.push({ level, message, data }), (options) =>
    resolveWorkBuddyElectronBinary({
      ...options,
      exists: () => false,
      readDirectory: () => [],
      readInstallLocations: async () => ["D:\\Program Files\\WorkBuddy"],
    }),
  );
  const [entry] = entries;
  // "complete": every source, the registry included, was consulted and held no
  // payload — as opposed to "environment", where nothing was looked at at all.
  // Telling those two apart is the whole point of the field, because they are
  // different bugs for whoever reads the log.
  assert.equal(entry.level, "warn");
  assert.equal(entry.message, "workbuddy: desktop app not found; credential decryption will fail");
  assert.equal(entry.data.searched, "complete", "the search outcome must be reported");
});

test("gatewayEnvironment never resolves for another in-app product", async () => {
  let asked = false;
  const { env, credential } = await gatewayEnvironment(
    OTHER,
    () => undefined,
    async () => {
      asked = true;
      return "x";
    },
  );
  assert.equal(asked, false);
  assert.equal(env[WORKBUDDY_ELECTRON_BIN_ENV], undefined);
  // Nothing to report for a product that needs no vendor client, and settings must
  // not be given a credential verdict it cannot act on.
  assert.equal(credential, undefined);
});

test("gatewayEnvironment keeps a configured binary untouched", async () => {
  const configured = "E:\\Custom\\WorkBuddy\\WorkBuddy.exe";
  const previous = process.env[WORKBUDDY_ELECTRON_BIN_ENV];
  process.env[WORKBUDDY_ELECTRON_BIN_ENV] = configured;
  let asked = false;
  try {
    const { env, credential } = await gatewayEnvironment(
      WORKBUDDY,
      () => undefined,
      async () => {
        asked = true;
        return "other";
      },
    );
    assert.equal(asked, false, "a configured binary must not be second-guessed");
    assert.equal(env[WORKBUDDY_ELECTRON_BIN_ENV], configured);
    // The user's own answer is not re-resolved, so there is no verdict about it to
    // report — a "missing" here would contradict the path they just gave us.
    assert.equal(credential, undefined);
  } finally {
    if (previous === undefined) delete process.env[WORKBUDDY_ELECTRON_BIN_ENV];
    else process.env[WORKBUDDY_ELECTRON_BIN_ENV] = previous;
  }
});

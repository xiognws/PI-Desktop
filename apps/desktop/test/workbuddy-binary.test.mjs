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
 */
import assert from "node:assert/strict";

import test from "node:test";

const { resolveWorkBuddyElectronBinary, WORKBUDDY_ELECTRON_BIN_ENV } = await import(
  "../electron/main/providers/workbuddy/binary.ts"
);
const { gatewayEnvironment } = await import("../electron/main/providers/gateway-process.ts");
const { IN_APP_PROVIDERS } = await import("../electron/main/providers/types.ts");

const WORKBUDDY = IN_APP_PROVIDERS.find((provider) => provider.product === "workbuddy");
/** Any in-app product that is not WorkBuddy; only `product` is consulted. */
const OTHER = { ...WORKBUDDY, id: "other-product", product: "other-product" };

/** A probe whose filesystem contains exactly the listed paths. */
function probe(paths, { env = {}, platform = "win32", installLocations = [] } = {}) {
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
      readInstallLocations: async () => installLocations,
    },
  };
}

const LOCAL_APP = "C:\\Users\\me\\AppData\\Local\\Programs\\WorkBuddy\\WorkBuddy.exe";

test("an explicit WORKBUDDY_ELECTRON_BIN wins without probing anything", async () => {
  const configured = "E:\\Custom\\WorkBuddy\\WorkBuddy.exe";
  const { probed, options } = probe([LOCAL_APP], {
    env: { [WORKBUDDY_ELECTRON_BIN_ENV]: configured, LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
  });
  assert.equal(await resolveWorkBuddyElectronBinary(options), configured);
  assert.deepEqual(probed, [], "no path should be touched when the user named the binary");
});

test("a blank WORKBUDDY_ELECTRON_BIN still probes, so an empty override cannot break sign-in", async () => {
  const { options } = probe([LOCAL_APP], {
    env: { [WORKBUDDY_ELECTRON_BIN_ENV]: "   ", LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
  });
  assert.equal(await resolveWorkBuddyElectronBinary(options), LOCAL_APP);
});

test("a per-user install under LOCALAPPDATA is found", async () => {
  const { options } = probe([LOCAL_APP], { env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" } });
  assert.equal(await resolveWorkBuddyElectronBinary(options), LOCAL_APP);
});

test("a machine-wide install under PROGRAMFILES is found", async () => {
  const machine = "C:\\Program Files\\WorkBuddy\\WorkBuddy.exe";
  const { options } = probe([machine], { env: { PROGRAMFILES: "C:\\Program Files" } });
  assert.equal(await resolveWorkBuddyElectronBinary(options), machine);
});

test("an install recorded only in the uninstall registry is found", async () => {
  const stored = "D:\\Program Files\\WorkBuddy\\WorkBuddy.exe";
  const { options } = probe([stored], { env: {}, installLocations: [stored] });
  assert.equal(await resolveWorkBuddyElectronBinary(options), stored);
});

test("a registry location that no longer exists is skipped", async () => {
  const gone = "D:\\Program Files\\WorkBuddy\\WorkBuddy.exe";
  const { options } = probe([], { env: {}, installLocations: [gone] });
  assert.equal(await resolveWorkBuddyElectronBinary(options), undefined);
});

test("an install on another drive is found by the drive sweep", async () => {
  const onD = "D:\\Program Files\\WorkBuddy\\WorkBuddy.exe";
  const { probed, options } = probe([onD], { env: {} });
  assert.equal(await resolveWorkBuddyElectronBinary(options), onD);
  assert.ok(probed.includes(onD), "the drive sweep must actually be exercised");
});

test("nothing installed resolves to undefined instead of guessing", async () => {
  const { options } = probe([], { env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" } });
  assert.equal(await resolveWorkBuddyElectronBinary(options), undefined);
});

test("a non-Windows platform is left to the bridge's own discovery", async () => {
  const { probed, options } = probe([LOCAL_APP], { env: {}, platform: "darwin" });
  assert.equal(await resolveWorkBuddyElectronBinary(options), undefined);
  assert.deepEqual(probed, []);
});

test("gatewayEnvironment injects the resolved binary for the WorkBuddy gateway", async () => {
  const resolved = "D:\\Program Files\\WorkBuddy\\WorkBuddy.exe";
  const levels = [];
  const env = await gatewayEnvironment(
    WORKBUDDY,
    (level) => levels.push(level),
    async () => resolved,
  );
  assert.equal(env[WORKBUDDY_ELECTRON_BIN_ENV], resolved);
  assert.deepEqual(levels, ["info"]);
});

test("gatewayEnvironment reports a missing app once, without failing the start", async () => {
  const levels = [];
  const env = await gatewayEnvironment(
    WORKBUDDY,
    (level) => levels.push(level),
    async () => undefined,
  );
  assert.equal(env[WORKBUDDY_ELECTRON_BIN_ENV], undefined);
  assert.deepEqual(levels, ["warn"]);
});

test("gatewayEnvironment never resolves for another in-app product", async () => {
  let asked = false;
  const env = await gatewayEnvironment(
    OTHER,
    () => undefined,
    async () => {
      asked = true;
      return "x";
    },
  );
  assert.equal(asked, false);
  assert.equal(env[WORKBUDDY_ELECTRON_BIN_ENV], undefined);
});

test("gatewayEnvironment keeps a configured binary untouched", async () => {
  const configured = "E:\\Custom\\WorkBuddy\\WorkBuddy.exe";
  const previous = process.env[WORKBUDDY_ELECTRON_BIN_ENV];
  process.env[WORKBUDDY_ELECTRON_BIN_ENV] = configured;
  let asked = false;
  try {
    const env = await gatewayEnvironment(
      WORKBUDDY,
      () => undefined,
      async () => {
        asked = true;
        return "other";
      },
    );
    assert.equal(asked, false, "a configured binary must not be second-guessed");
    assert.equal(env[WORKBUDDY_ELECTRON_BIN_ENV], configured);
  } finally {
    if (previous === undefined) delete process.env[WORKBUDDY_ELECTRON_BIN_ENV];
    else process.env[WORKBUDDY_ELECTRON_BIN_ENV] = previous;
  }
});

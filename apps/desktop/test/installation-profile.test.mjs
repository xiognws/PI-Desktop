import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  DEFAULT_DATA_FOLDER,
  INSTALLATION_PROFILE_FILE,
  installationDataFolder,
  installationUserDataName,
  loadInstallationProfile,
  parseInstallationProfile,
} = await import("../electron/main/installation-profile.ts");
const {
  applyDevelopmentUserData,
  INSTALLATION_DATA_DIR_NAME,
  installationHomeDataDirName,
  resolveDataDir,
} = await import("../electron/main/data-paths.ts");
const {
  clearStagedInstallationProfile,
  installationProfileForSuffix,
  installationSuffixFromArgs,
  stageInstallationProfile,
} = await import("../../../scripts/installation-profile.mjs");

let counter = 0;
/** A throwaway directory the test owns and removes when it is done. */
function scratch(label) {
  counter += 1;
  const dir = join(tmpdir(), `piworkspace-${label}-${process.pid}-${counter}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** `loadInstallationProfile`, with its one-line boot log captured. */
function load(file) {
  const log = [];
  const warn = [];
  const profile = loadInstallationProfile(file, {
    log: (message) => log.push(message),
    warn: (message) => warn.push(message),
  });
  return { profile, log, warn };
}

// Derived the same way the packaging script derives them: read the two
// constants out of the shared source rather than duplicating them here, so a
// rename updates both sides of the round trip together.
const protocolSource = readFileSync(
  join(here, "..", "..", "..", "packages", "shared", "src", "protocol.ts"),
  "utf8",
);
const APP_NAME = /export const APP_NAME = "([^"]+)"/.exec(protocolSource)[1];
const DATA_IDENTIFIER = /export const DATA_IDENTIFIER = "([^"]+)"/.exec(protocolSource)[1];
const SURFACES = {
  dataFolder: `${DATA_IDENTIFIER}-surfaces`,
  userDataName: `${APP_NAME.replace(/[^a-zA-Z0-9.-]/g, "-")}-surfaces`,
};

test("an artifact without installation.json keeps the shipped names", () => {
  const base = scratch("no-profile");
  try {
    const file = join(base, INSTALLATION_PROFILE_FILE);
    const { profile, log, warn } = load(file);

    // Old installations have no such file. They must keep exactly the folder,
    // userData directory and home profile they have always had.
    assert.equal(profile, null);
    assert.equal(warn.length, 0);
    assert.equal(log.length, 1, "the fallback is reported, not silent");
    assert.match(log[0], /no installation\.json/);
    assert.match(log[0], /shipped installation identity/);

    assert.equal(installationDataFolder(null), "PiWorkspace");
    assert.equal(DEFAULT_DATA_FOLDER, "PiWorkspace");
    assert.equal(installationUserDataName(null, false), "userdata");
    assert.equal(installationUserDataName(null, true), "userdata-dev");
    assert.equal(installationHomeDataDirName(null, false), INSTALLATION_DATA_DIR_NAME);
    assert.equal(installationHomeDataDirName(null, true), ".piworkspace-dev");
    assert.equal(
      resolveDataDir({ override: undefined, development: false, home: base }),
      join(base, INSTALLATION_DATA_DIR_NAME),
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("an artifact with installation.json adopts the folder and userData it names", () => {
  const base = scratch("profile");
  try {
    const file = join(base, INSTALLATION_PROFILE_FILE);
    writeFileSync(file, `${JSON.stringify(SURFACES, null, 2)}\n`);

    const { profile, log, warn } = load(file);
    assert.deepEqual(profile, SURFACES);
    assert.equal(warn.length, 0, "a usable file needs no complaint");
    assert.equal(log.length, 0);

    // Both of the directories that collide between two installations move.
    assert.equal(installationDataFolder(profile), "PiWorkspace-surfaces");
    assert.notEqual(installationDataFolder(profile), installationDataFolder(null));
    assert.equal(installationUserDataName(profile, false), SURFACES.userDataName);
    assert.equal(installationUserDataName(profile, true), `${SURFACES.userDataName}-dev`);

    // The fallback home profile (no second drive, or macOS/Linux) moves with it,
    // or the two installations would share one database there instead.
    assert.equal(installationHomeDataDirName(profile, false), ".piworkspace-surfaces");
    assert.equal(
      resolveDataDir({ override: undefined, development: false, home: base, profile }),
      join(base, ".piworkspace-surfaces"),
    );

    // An explicit directory still wins over the artifact's own names: that is
    // how the E2E harnesses and probe installations choose a root.
    const explicit = join(base, "explicit");
    assert.equal(
      resolveDataDir({ override: explicit, development: false, home: base, profile }),
      explicit,
    );

    // And when there is no release root to name, the profile's `userDataName`
    // is used under appData for a shipped build too 閳?the lock must not be
    // shared even on a single-drive machine.
    const calls = [];
    applyDevelopmentUserData(
      {
        commandLine: { hasSwitch: () => false },
        getPath: () => join(base, "appData"),
        setPath: (name, path) => calls.push([name, path]),
      },
      false,
      profile.userDataName,
    );
    assert.deepEqual(calls, [
      ["userData", join(base, "appData", SURFACES.userDataName)],
    ]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("an unusable installation.json falls back to the shipped names and says why", () => {
  const base = scratch("bad-profile");
  try {
    const file = join(base, INSTALLATION_PROFILE_FILE);
    const cases = [
      ["not JSON", /is not valid JSON/],
      ["", /is not valid JSON/],
      ["[]", /is not a JSON object/],
      ["null", /is not a JSON object/],
      ['{"dataFolder":"PiWorkspace-surfaces"}', /no usable `userDataName`/],
      ['{"userDataName":"Pi-Workspace-surfaces"}', /no usable `dataFolder`/],
      ['{"dataFolder":"","userDataName":"Pi-Workspace-surfaces"}', /no usable `dataFolder`/],
      [
        `{"dataFolder":"PiWorkspace-surfaces","userDataName":"   "}`,
        /no usable `userDataName`/,
      ],
      [
        '{"dataFolder":"../PiWorkspace","userDataName":"Pi-Workspace-surfaces"}',
        /no usable `dataFolder`/,
      ],
      ['{"dataFolder":1,"userDataName":"Pi-Workspace-surfaces"}', /no usable `dataFolder`/],
    ];

    for (const [text, reason] of cases) {
      writeFileSync(file, text);
      const { profile, warn } = load(file);
      // Never panic, never silently join the other installation: the shipped
      // names are the safe answer, and the boot log says which file was wrong.
      assert.equal(profile, null, `expected a fallback for ${JSON.stringify(text)}`);
      assert.equal(warn.length, 1);
      assert.match(warn[0], /shipped installation identity/);
      assert.match(warn[0], reason);
    }

    // A profile that only sanitizes cleanly is still rejected: rewriting a name
    // would split one installation across two directories.
    assert.equal(parseInstallationProfile('{"dataFolder":"..","userDataName":"x"}').ok, false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the packaging flag writes an identity the main process reads back", () => {
  const base = scratch("stage");
  try {
    // Argument forms the build accepts, and the ones it must refuse.
    assert.equal(installationSuffixFromArgs([]), null);
    assert.equal(installationSuffixFromArgs(["--skip-deps"]), null);
    assert.equal(installationSuffixFromArgs(["--installation-suffix=surfaces"]), "surfaces");
    assert.equal(
      installationSuffixFromArgs(["--skip-verify", "--installation-suffix", "surfaces"]),
      "surfaces",
    );
    assert.throws(() => installationSuffixFromArgs(["--installation-suffix"]), /needs a value/);
    assert.throws(
      () => installationSuffixFromArgs(["--installation-suffix", "--skip-verify"]),
      /needs a value/,
    );
    // Validated where the flag is parsed, so a typo fails before anything is
    // built instead of naming a wrong folder after a twenty-minute compile.
    assert.equal(installationSuffixFromArgs(["--installation-suffix=Surfaces"]), "surfaces");
    assert.throws(
      () => installationSuffixFromArgs(["--installation-suffix=Sur faces"]),
      /invalid installation suffix/,
    );
    assert.throws(() => installationProfileForSuffix("Sur faces"), /invalid installation suffix/);
    assert.throws(() => installationProfileForSuffix("../x"), /invalid installation suffix/);

    // The values match the example in the brief: the data folder keeps the
    // storage identifier's spelling, the profile follows the product name.
    const profile = installationProfileForSuffix("surfaces");
    assert.deepEqual(profile, SURFACES);

    // Staged where `extraResources` picks it up, and removed again so the next
    // identity-less build cannot inherit it.
    assert.equal(stageInstallationProfile(null, { dir: base }), null);
    assert.equal(existsSync(join(base, INSTALLATION_PROFILE_FILE)), false);

    const staged = stageInstallationProfile("surfaces", { dir: base });
    assert.deepEqual(staged, SURFACES);
    const written = JSON.parse(readFileSync(join(base, INSTALLATION_PROFILE_FILE), "utf8"));
    assert.deepEqual(Object.keys(written).sort(), ["dataFolder", "userDataName"]);
    assert.deepEqual(written, SURFACES);

    // The round trip is the contract between the build and the boot.
    const { profile: read } = load(join(base, INSTALLATION_PROFILE_FILE));
    assert.deepEqual(read, SURFACES);

    clearStagedInstallationProfile({ dir: base });
    assert.equal(existsSync(join(base, INSTALLATION_PROFILE_FILE)), false);
    clearStagedInstallationProfile({ dir: base });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("main reads the artifact identity before it asks for the single-instance lock", async () => {
  // The lock is derived from `userData`, so the profile has to be applied first;
  // otherwise a running installation refuses the lock and the second one quits
  // on arrival without a window.
  const { readMainModule } = await import("./helpers/source-contracts.mjs");
  const source = await readMainModule("installation.ts");
  const read = source.indexOf("loadInstallationProfile(");
  const root = source.indexOf("applyReleaseDataRoot(");
  const lock = source.indexOf("app.requestSingleInstanceLock()");

  assert.ok(read > 0, "main must read the artifact identity");
  assert.ok(root > 0, "main must publish its data root");
  assert.ok(lock > 0, "main must request the single-instance lock");
  assert.ok(read < root, "the identity has to be read before the root is named");
  assert.ok(root < lock, "userData has to be set before the lock is requested");
  assert.match(source, /applyReleaseDataRoot\(isDevelopmentBuild, installationProfile\)/);
  assert.match(source, /app\.isPackaged/);
});

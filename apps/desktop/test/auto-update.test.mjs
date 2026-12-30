import {
  readAppSource,
  readSettingsSource,
  readMainSource,
  readSharedTypesSource,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [
  protocolSource,
  typesSource,
  updaterSource,
  mainSource,
  menuSource,
  apiSource,
  bannerSource,
  releaseNotesDialogSource,
  settingsSource,
  appSource,
  stylesSource,
  pkgSource,
  buildReleaseSource,
  releaseWorkflowSource,
  enSource,
  zhSource,
  changelogSource,
  changelogLoaderSource,
  englishChangelogSource,
] = await Promise.all([
  read("../../../packages/shared/src/protocol.ts"),
  readSharedTypesSource(),
  read("../electron/main/updater.ts"),
  readMainSource(),
  read("../electron/main/application-menu.ts"),
  read("../src/lib/api.ts"),
  read("../src/components/UpdateBanner.tsx"),
  read("../src/components/ReleaseNotesDialog.tsx"),
  readSettingsSource(),
  readAppSource(),
  loadStyles(),
  read("../package.json"),
  read("../../../scripts/build-desktop-release.mjs"),
  read("../../../.github/workflows/release.yml"),
  read("../../../packages/i18n/src/locales/en/index.ts"),
  read("../../../packages/i18n/src/locales/zh-CN/index.ts"),
  read("../../../packages/shared/src/changelog.ts"),
  read("../../../packages/shared/src/changelog-loader.ts"),
  read("../../../packages/shared/src/changelog-en.ts"),
]);

test("update IPC channels are declared and whitelisted for the preload bridge", () => {
  for (const channel of [
    "updatesGetState",
    "updatesCheck",
    "updatesDownload",
    "updatesInstall",
    "updatesOpenReleases",
    "updatesDismiss",
    "updatesState",
  ]) {
    assert.match(protocolSource, new RegExp(`${channel}:`), channel);
  }
  // The whitelist derives from the IPC map, so declaring is allowing.
  assert.match(protocolSource, /\.\.\.Object\.values\(IPC\.invoke\)/);
  assert.match(protocolSource, /\.\.\.Object\.values\(IPC\.event\)/);
  assert.match(typesSource, /export type UpdateState = \{/);
  assert.match(
    typesSource,
    /releaseNotes\?: string/,
    "UpdateState carries localized product notes from Main",
  );
});

test("main process keeps update IPC registered but never starts online checks", () => {
  for (const channel of [
    "IPC.invoke.updatesGetState",
    "IPC.invoke.updatesCheck",
    "IPC.invoke.updatesDownload",
    "IPC.invoke.updatesInstall",
    "IPC.invoke.updatesOpenReleases",
    "IPC.invoke.updatesDismiss",
  ]) {
    assert.ok(mainSource.includes(channel), channel);
  }
  assert.match(mainSource, /new AppUpdaterController\(/);
  assert.match(mainSource, /isPackaged:\s*!isDevelopmentBuild/);
  assert.doesNotMatch(mainSource, /updater\.startAutoCheck\(\)/);
  assert.doesNotMatch(mainSource, /updater\.reclaimRelocatedUpdateCache\(\)/);
  assert.match(mainSource, /Online updates are intentionally disabled/);
  assert.match(mainSource, /updater\.dispose\(\)/);
});

test("updater gates delivery mode by platform and delivery policy", () => {
  // The pure policy tests cover platform capability and portable defaults.
  assert.match(updaterSource, /resolveUpdateModePolicy/);
  assert.match(updaterSource, /resolveDefaultUpdatePreference/);
  assert.match(updaterSource, /supportsAutomaticUpdates/);
  assert.match(updaterSource, /piDistribution/);
  assert.match(updaterSource, /autoUpdater\.autoDownload = false/);
  assert.match(updaterSource, /autoUpdater\.autoInstallOnAppQuit = false/);
  assert.match(updaterSource, /autoUpdater\.autoDownload = mode === "in-app"/);
  assert.match(updaterSource, /autoUpdater\.autoInstallOnAppQuit = mode === "in-app"/);
  assert.match(updaterSource, /this\.applyPreference\(preference, false\)/);
  assert.match(updaterSource, /manualReminderTracker/);
  assert.match(updaterSource, /applyPreference\(this\.preference, false\)/);
  assert.match(updaterSource, /resolveStoredUpdatePreference/);
  assert.match(updaterSource, /if \(!preferenceChanged\) return/);
  // Channel policy replaced the hard-coded `allowPrerelease = false`: one place
  // owns the provider configuration for both channels, and it always resets the
  // downgrade flag electron-updater's channel setter turns on (#2846).
  assert.match(updaterSource, /resolveStoredUpdateChannel/);
  assert.match(
    updaterSource,
    /this\.applyChannelPolicy\(\)/,
    "the channel must reach electron-updater from one place",
  );
  assert.match(
    updaterSource,
    /autoUpdater\.allowDowngrade = false/,
    "a beta install must never be replaced by an older stable",
  );
  assert.match(updaterSource, /quitAndInstall/);
  assert.match(
    updaterSource,
    /private installRequested = false/,
    "the install request is latched so the shutdown path can see it",
  );
  assert.match(
    updaterSource,
    /isInstallingUpdate\(\): boolean/,
    "the shutdown path must be able to ask whether this quit is an update restart",
  );
  assert.match(
    updaterSource,
    /this\.installRequested = true;[\s\S]*?autoUpdater\.quitAndInstall\(/,
    "the latch must be set before quitAndInstall spawns the installer",
  );
  assert.match(
    updaterSource,
    /state\.status === "downloaded"[\s\S]*return this\.state/,
  );
  assert.match(updaterSource, /autoUpdater\.on\("error"/);
  assert.doesNotMatch(updaterSource, /vastsa/);
  assert.match(
    updaterSource,
    /formatChangelogNotes/,
    "in-app localized notes attach from the shared changelog catalog",
  );
  assert.match(
    updaterSource,
    /releaseNotes: this\.notesFor/,
    "discovery and download events attach releaseNotes on UpdateState",
  );
  assert.match(
    updaterSource,
    /refreshReleaseNotes/,
    "locale changes re-resolve notes without a new feed check",
  );
  assert.match(
    updaterSource,
    /AUTO_CHECK_TIMEOUT_MS = 8_000/,
    "auto GitHub checks must not wait for Chromium's ~60s socket timeout",
  );
  assert.match(updaterSource, /raceWithTimeout/);
  assert.match(updaterSource, /UPDATE_CHECK_TIMEOUT/);
  assert.match(
    updaterSource,
    /status === "checking"[\s\S]*status: "idle"/,
    "a timed-out auto-check must leave checking so the next interval can run",
  );
});

test("renderer keeps the updates API internal and exposes no update entry points", () => {
  assert.match(apiSource, /updatesGetState:/);
  assert.match(apiSource, /updatesCheck:/);
  assert.match(apiSource, /updatesInstall:/);
  assert.match(apiSource, /onUpdateState:/);
  assert.match(releaseNotesDialogSource, /loadChangelogCatalog\(locale\)/);
  assert.match(releaseNotesDialogSource, /setLoadedCatalog\(\{ locale, entries: catalog \}\)/);
  assert.match(changelogLoaderSource, /import\("\.\/changelog-en\.js"\)/);
  assert.match(changelogLoaderSource, /import\("\.\/changelog-zh-CN\.js"\)/);
  assert.doesNotMatch(settingsSource, /<UpdatesRow/);
  assert.doesNotMatch(settingsSource, /update-settings-notes|updates\.whatsNew|updates\.releaseNotes/);
  assert.doesNotMatch(settingsSource, /RELEASE_UPDATE_CARDS|updateCardReleaseList|useUpdateCardsRequest/);
  assert.doesNotMatch(appSource, /<UpdateBanner/);
  assert.doesNotMatch(appSource, /<UpdateCardsHost/);
  assert.doesNotMatch(appSource, /api\.updatesCheck\(\)/);
});

test("check-for-updates is not reachable from the application menu", () => {
  assert.match(protocolSource, /"checkForUpdates",/);
  assert.doesNotMatch(menuSource, /checkForUpdates/);
  for (const source of [enSource, zhSource]) {
    assert.match(source, /checkForUpdates:/);
    assert.match(source, /updates: \{/);
    for (const key of [
      "upToDate",
      "downloading",
      "downloaded",
      "restart",
      "whatsNew",
      "releaseNotes",
      "closeReleaseNotes",
      "currentBadge",
      "availableBadge",
      "preferenceTitle",
      "preferenceDesc",
      "automatic",
      "manual",
      "automaticUnsupported",
      "automaticPortableWarning",
      "preferenceSaveFailed",
    ]) {
      assert.match(source, new RegExp(`${key}:`), key);
    }
  }
});

test("packaging ships no online update feed or authorship metadata", async () => {
  const pkg = JSON.parse(pkgSource);
  assert.ok(pkg.dependencies["electron-updater"], "electron-updater dependency");
  assert.equal(pkg.build.productName, "Pi Workspace");
  assert.equal(pkg.build.publish, undefined);
  assert.equal(pkg.homepage, undefined);
  assert.equal(pkg.author, undefined);
  assert.equal(
    pkg.build.win.extraResources.find(({ from }) => from === "resources/app-update.yml"),
    undefined,
  );
  await assert.rejects(
    stat(new URL("../resources/app-update.yml", import.meta.url)),
    "no update feed config is shipped",
  );
  const macTargets = pkg.build.mac.target.map((entry) => entry.target);
  assert.ok(macTargets.includes("zip"), "mac zip target (Squirrel.Mac feed)");
  // electron-builder must never self-publish (implicit tag publishing would
  // fail on the missing token and race the softprops release step).
  for (const script of ["dist:mac", "dist:win", "dist:linux"]) {
    assert.match(
      pkg.scripts[script],
      /--publish never|build-desktop-release\.mjs/,
      script,
    );
  }
  assert.match(pkg.scripts.dist, /build-desktop-release\.mjs/);
  assert.equal(pkg.build.linux.executableName, "pi-desktop");
  const linuxTargets = pkg.build.linux.target.map((entry) => entry.target);
  assert.deepEqual(
    linuxTargets,
    ["AppImage", "deb", "rpm"],
    "Linux release targets",
  );
  // Scoped package name is not a valid deb/rpm package or file name.
  assert.equal(pkg.build.deb.packageName, "pi-desktop");
  assert.equal(pkg.build.rpm.packageName, "pi-desktop");
  assert.ok(!pkg.build.deb.artifactName.includes("${name}"), "deb artifactName");
  assert.equal(
    pkg.build.rpm.artifactName,
    "pi-desktop-${version}-${arch}.${ext}",
    "rpm artifactName",
  );
  assert.deepEqual(
    pkg.build.rpm.fpm,
    ["--rpm-rpmbuild-define", "_build_id_links none"],
    "rpm build-id configuration",
  );
  // Windows ships only the single portable executable.
  assert.equal(pkg.build.win.executableName, "PI-Workspace");
  assert.equal(pkg.build.win.artifactName, "PI-Workspace.exe");
  assert.equal(pkg.build.nsis, undefined);
  const winTargets = pkg.build.win.target.map((entry) => entry.target);
  assert.deepEqual(winTargets, ["portable"], "Windows release targets");
  assert.equal(pkg.build.portable.artifactName, "PI-Workspace.exe", "portable artifact name");
  assert.equal(pkg.build.extraMetadata.piDistribution, "installed");
  assert.match(pkg.scripts["dist:win"], /build-desktop-release\.mjs win/);
  assert.match(buildReleaseSource, /"--win",\s*"portable"/);
  assert.match(buildReleaseSource, /piDistribution=portable/);
  assert.match(buildReleaseSource, /"--publish",\s*"never"/);
  // Local Windows builds write to an isolated output directory outside the
  // deployed portable runtime tree; the guard runs before the clean, and the
  // portable executable is copied into place instead of wiping the tree.
  assert.match(buildReleaseSource, /assertOutputNotInUse\(\{\s*outputDir:\s*LOCAL_WINDOWS_OUTPUT_DIR\s*\}\)/);
  assert.match(buildReleaseSource, /rm\(LOCAL_WINDOWS_OUTPUT_DIR/);
  assert.match(buildReleaseSource, /deployWindowsOutput\(\{\s*sourceDir:\s*LOCAL_WINDOWS_OUTPUT_DIR\s*\}\)/);
  assert.doesNotMatch(buildReleaseSource, /WINDOWS_RELEASE_DIR/);
  assert.doesNotMatch(buildReleaseSource, /rm\(WINDOWS_RELEASE_DIR|rm\(RELEASE_DIR/);
  assert.doesNotMatch(buildReleaseSource, /"nsis"|"zip"/);
  assert.doesNotMatch(buildReleaseSource, /piDistribution=installed|piDistribution=zip/);
  assert.match(
    buildReleaseSource,
    /shell:\s*process\.platform === "win32"/,
    "Windows must launch the pnpm.cmd shim through a shell",
  );
  // The upload step must carry every updater feed, and the release publishes
  // all platforms unfiltered (D126/D285).
  assert.match(releaseWorkflowSource, /release\/\*\.zip/);
  assert.match(releaseWorkflowSource, /release\/\*\.rpm/);
  assert.match(releaseWorkflowSource, /release\/latest\*\.yml/);
  assert.match(releaseWorkflowSource, /files: dist\/\*/);
});

test("shared shipped-locale changelog is the in-app notes source of truth", () => {
  assert.match(changelogSource, /export const CHANGELOG/);
  assert.match(changelogSource, /formatChangelogNotes/);
  assert.match(changelogSource, /"zh-CN"/);
  assert.match(englishChangelogSource, /version: "0\.2\.7"/);
  assert.match(
    mainSource,
    /getLocale:\s*\(\)\s*=>\s*(?:updaterLocale|mainState\.updaterLocale)/,
    "Main supplies product locale to the updater for note selection",
  );
  assert.match(mainSource, /updater\.refreshReleaseNotes\(\)/);
  assert.match(stylesSource, /\.update-notice-notes/);
  assert.match(stylesSource, /\.update-settings-notes/);
});

test("update cache relocation and cleanup preserve the delta-update path", async () => {
  const updateCacheSource = await read("../electron/main/update-cache.ts");
  const maintenanceSource = await read("../electron/main/update-cache-maintenance.ts");
  assert.match(updateCacheSource, /PI_DESKTOP_UPDATE_CACHE_DIR/);
  assert.match(updaterSource, /new RelocatedNsisUpdater\(baseCachePath\)/);
  assert.match(updaterSource, /relocateUpdateCacheBasePath\(this\.app, baseCachePath\)/);
  assert.match(maintenanceSource, /readFileSync\([\s\S]*app-update\.yml/);
  assert.match(mainSource, /reclaimRelocatedUpdateCache/);
  assert.match(updateCacheSource, /UPDATE_INSTALLER_BASELINE_NAME/);
  assert.match(updateCacheSource, /UPDATE_BLOCKMAP_BASELINE_NAME/);
  assert.match(updateCacheSource, /UPDATE_DOWNLOAD_DIR_NAME/);
});

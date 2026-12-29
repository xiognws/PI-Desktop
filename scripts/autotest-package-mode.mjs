/**
 * Autotest packaging mode for desktop releases.
 *
 * The autotest service (engine binary, prompts, runner, ui-shell, ui/dist) is
 * bundled into the installer only when the build asks for it. This module holds
 * the pure decision logic: parse the mode flag, strip every autotest entry from
 * a build config, and report which bundled sources are missing.
 *
 * The second concern here is the local unpacked Electron distribution: reuse
 * the one the install already contains instead of letting electron-builder
 * fetch a runtime from GitHub, which hangs for minutes on a host without
 * access to it.
 *
 * No side effects: nothing here reads process.argv, writes files or exits. The
 * Electron probe only stats and reads files the install already produced.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const WITH_AUTOTEST_FLAG = "--with-autotest";
export const NO_AUTOTEST_FLAG = "--no-autotest";

/** Platform sections whose `extraResources` may carry autotest entries. */
const PLATFORM_SECTIONS = ["win", "mac", "linux"];

/** `.deps` is a legacy Python engine directory; its absence is not fatal. */
const OPTIONAL_SOURCE_SEGMENTS = [".deps"];

const BUNDLE_HINTS = [
  {
    match: (fromPath) => /(^|[/\\])pi-autotest(\.exe)?$/.test(fromPath),
    script: "bundle:autotest-engine",
  },
  {
    match: (fromPath) => /(^|[/\\])services[/\\]autotest[/\\]ui([/\\]|$)/.test(fromPath),
    script: "bundle:autotest-ui",
  },
];

function isAutotestBuildFlag(arg) {
  return /^--[A-Za-z0-9-]*autotest[A-Za-z0-9-]*(=.*)?$/i.test(arg);
}

/**
 * Resolve the packaging mode from raw CLI arguments.
 *
 * Defaults to bundling autotest. An explicit `--no-autotest` disables it.
 * Passing both flags, or an unknown autotest-related flag, is an error instead
 * of a silent guess.
 *
 * @param {string[]} argv
 * @returns {{ withAutotest: boolean }}
 */
export function resolveAutotestMode(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  let seenWith = false;
  let seenWithout = false;

  for (const arg of args) {
    if (typeof arg !== "string" || !isAutotestBuildFlag(arg)) {
      continue;
    }
    if (arg === WITH_AUTOTEST_FLAG) {
      seenWith = true;
      continue;
    }
    if (arg === NO_AUTOTEST_FLAG) {
      seenWithout = true;
      continue;
    }
    throw new Error(
      `Unknown autotest packaging flag: ${arg}. Supported flags: ${WITH_AUTOTEST_FLAG}, ${NO_AUTOTEST_FLAG}.`,
    );
  }

  if (seenWith && seenWithout) {
    throw new Error(
      `Conflicting autotest packaging flags: ${WITH_AUTOTEST_FLAG} and ${NO_AUTOTEST_FLAG} cannot be combined.`,
    );
  }

  return { withAutotest: !seenWithout };
}

/** Remove the mode flags so they are never forwarded to electron-builder. */
export function stripAutotestModeFlags(argv = []) {
  return (Array.isArray(argv) ? argv : []).filter(
    (arg) => arg !== WITH_AUTOTEST_FLAG && arg !== NO_AUTOTEST_FLAG,
  );
}

/**
 * True when an `extraResources` entry ships autotest content.
 *
 * @param {{ from?: string, to?: string } | undefined} entry
 */
export function isAutotestResource(entry) {
  if (entry == null || typeof entry !== "object" || typeof entry.to !== "string") {
    return false;
  }
  const target = entry.to.replace(/\\/g, "/");
  return (
    target === "autotest" ||
    target.startsWith("autotest/") ||
    target === "pi-autotest.exe"
  );
}

function filterExtraResources(section) {
  if (section == null || typeof section !== "object" || Array.isArray(section)) {
    return section;
  }
  if (!Array.isArray(section.extraResources)) {
    return section;
  }
  return {
    ...section,
    extraResources: section.extraResources.filter((entry) => !isAutotestResource(entry)),
  };
}

/**
 * Deep-copy a build config and drop every autotest entry from the top-level
 * `extraResources` and from each platform section's own `extraResources`
 * (electron-builder merges both). Non-autotest entries keep their order.
 *
 * @template {object} T
 * @param {T} buildConfig
 * @returns {T}
 */
export function stripAutotestResources(buildConfig) {
  if (buildConfig == null || typeof buildConfig !== "object") {
    throw new TypeError("stripAutotestResources expects a build config object");
  }

  const clone = structuredClone(buildConfig);
  const stripped = filterExtraResources(clone);
  for (const sectionKey of PLATFORM_SECTIONS) {
    if (stripped[sectionKey] != null && typeof stripped[sectionKey] === "object") {
      stripped[sectionKey] = filterExtraResources(stripped[sectionKey]);
    }
  }
  return stripped;
}

function remedyFor(fromPath) {
  for (const hint of BUNDLE_HINTS) {
    if (hint.match(fromPath)) {
      return `run \`pnpm ${hint.script}\``;
    }
  }
  return "expected in the repository (no bundle script produces it)";
}

function collectAutotestResources(buildConfig) {
  const resources = [];
  const push = (sectionKey, section) => {
    if (!Array.isArray(section?.extraResources)) {
      return;
    }
    for (const entry of section.extraResources) {
      if (isAutotestResource(entry)) {
        resources.push({ sectionKey, entry });
      }
    }
  };
  if (buildConfig != null && typeof buildConfig === "object") {
    push("root", buildConfig);
    for (const sectionKey of PLATFORM_SECTIONS) {
      push(sectionKey, buildConfig[sectionKey]);
    }
  }
  return resources;
}

function isOptionalSource(fromPath) {
  const normalized = fromPath.replace(/\\/g, "/");
  return OPTIONAL_SOURCE_SEGMENTS.some(
    (segment) => normalized === segment || normalized.endsWith(`/${segment}`),
  );
}

/**
 * Check that every autotest source referenced by the build config exists.
 *
 * `from` paths resolve against `apps/desktop`, the electron-builder project
 * directory. Missing required sources land in `missing`; the legacy `.deps`
 * directory only produces a `warnings` entry.
 *
 * @param {object} buildConfig
 * @param {string} repoRoot absolute repository root
 * @returns {{ missing: string[], warnings: string[] }}
 */
export function assertAutotestSources(buildConfig, repoRoot) {
  if (typeof repoRoot !== "string" || repoRoot.length === 0) {
    throw new TypeError("assertAutotestSources requires a repoRoot path");
  }

  const projectDir = path.join(repoRoot, "apps", "desktop");
  const missing = [];
  const warnings = [];

  for (const { sectionKey, entry } of collectAutotestResources(buildConfig)) {
    if (typeof entry.from !== "string" || entry.from.length === 0) {
      continue;
    }
    const absoluteSource = path.resolve(projectDir, entry.from);
    if (existsSync(absoluteSource)) {
      continue;
    }
    const description = `${entry.to} (from ${entry.from}, ${sectionKey})`;
    if (isOptionalSource(entry.from)) {
      warnings.push(`${description} is absent — skipped, optional source.`);
      continue;
    }
    missing.push(`${description} — ${remedyFor(entry.from)}`);
  }

  return { missing, warnings };
}

/* ------------------------------------------------------------------------- *
 * Local unpacked Electron distribution
 * ------------------------------------------------------------------------- */

/**
 * electron-builder config key pointing at an already unpacked Electron runtime.
 * Passed on the CLI as `-c.electronDist=<path>`.
 */
export const ELECTRON_DIST_CONFIG_ARG = "-c.electronDist";

/** Entry that makes an unpacked dist runnable, per platform. */
const ELECTRON_DIST_ENTRIES = {
  win32: ["electron.exe"],
  darwin: ["Electron.app"],
  linux: ["electron"],
};

function parseComparableVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value ?? "").trim());
  if (match == null) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareParsedVersions(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) {
      return left[index] < right[index] ? -1 : 1;
    }
  }
  return 0;
}

function isWildcardPart(part) {
  return /^[*x]$/i.test(part);
}

function matchesComparator(installedRaw, comparator) {
  const match = /^(\^|~|>=|<=|>|<|=)?\s*v?(.+)$/.exec(comparator);
  if (match == null) {
    return false;
  }
  const operator = match[1] ?? "";
  const target = match[2].trim();
  if (target === "" || isWildcardPart(target)) {
    return true;
  }

  // Partial (`43`, `43.6`) and wildcard (`43.x`) forms compare a prefix.
  const targetParts = target.split(".");
  if (targetParts.length < 3 || targetParts.some(isWildcardPart)) {
    const installed = parseComparableVersion(installedRaw);
    if (installed == null) {
      return false;
    }
    for (let index = 0; index < targetParts.length; index += 1) {
      const part = targetParts[index];
      if (isWildcardPart(part)) {
        return true;
      }
      if (Number(part) !== installed[index]) {
        return false;
      }
    }
    return true;
  }

  const installed = parseComparableVersion(installedRaw);
  const bound = parseComparableVersion(target);
  if (installed == null || bound == null) {
    return false;
  }
  const order = compareParsedVersions(installed, bound);
  switch (operator) {
    case "":
    case "=":
      return order === 0;
    case ">":
      return order > 0;
    case ">=":
      return order >= 0;
    case "<":
      return order < 0;
    case "<=":
      return order <= 0;
    case "~":
      return installed[0] === bound[0] && installed[1] === bound[1] && order >= 0;
    case "^":
      // npm semantics: `^0.x.y` pins the minor, `^x.y.z` pins the major.
      if (bound[0] === 0) {
        return installed[0] === 0 && installed[1] === bound[1] && order >= 0;
      }
      return installed[0] === bound[0] && order >= 0;
    default:
      return false;
  }
}

/**
 * Whether an installed Electron version satisfies a declared dependency value.
 *
 * `expectedVersion` may be a concrete version (`43.6.0`) or the range form
 * `apps/desktop/package.json` actually declares (`^43.4.1`). String equality
 * alone would never match a range, so both forms are accepted. Unsupported
 * syntax counts as "no match": the caller then keeps electron-builder's own
 * provisioning instead of guessing.
 *
 * @param {string} installedVersion
 * @param {string} expectedVersion
 * @returns {boolean}
 */
export function electronVersionMatches(installedVersion, expectedVersion) {
  if (typeof expectedVersion !== "string" || expectedVersion.trim().length === 0) {
    throw new TypeError("electronVersionMatches requires an expectedVersion");
  }
  const installed = String(installedVersion ?? "").trim().replace(/^[v=]+/, "");
  if (installed.length === 0) {
    return false;
  }
  return expectedVersion
    .split("||")
    .map((range) => range.trim())
    .filter((range) => range.length > 0)
    .some((range) =>
      range.split(/\s+/).every((comparator) => matchesComparator(installed, comparator)),
    );
}

/**
 * Read-only probe of `<repoRoot>/node_modules/electron`.
 *
 * @param {{ repoRoot: string, platform?: NodeJS.Platform }} options
 * @returns {{
 *   electronDir: string,
 *   distPath: string,
 *   packageVersion: string | null,
 *   entryName: string,
 *   hasEntry: boolean,
 * }}
 */
export function inspectElectronDist({ repoRoot, platform = process.platform } = {}) {
  if (typeof repoRoot !== "string" || repoRoot.length === 0) {
    throw new TypeError("inspectElectronDist requires a repoRoot path");
  }
  const electronDir = path.resolve(repoRoot, "node_modules", "electron");
  const distPath = path.join(electronDir, "dist");
  const entries = ELECTRON_DIST_ENTRIES[platform] ?? ELECTRON_DIST_ENTRIES.linux;
  const observedEntry = entries.find((name) => existsSync(path.join(distPath, name)));

  let packageVersion = null;
  try {
    const manifest = JSON.parse(readFileSync(path.join(electronDir, "package.json"), "utf8"));
    packageVersion = typeof manifest.version === "string" ? manifest.version : null;
  } catch {
    packageVersion = null;
  }

  return {
    electronDir,
    distPath,
    packageVersion,
    entryName: observedEntry ?? entries[0],
    hasEntry: observedEntry != null,
  };
}

/**
 * Resolve the unpacked Electron dist shipped by the current install.
 *
 * Returns a value only when the dist is complete **and** its version matches
 * `expectedVersion`; any other state returns `null` so the caller falls back to
 * electron-builder's own provisioning.
 *
 * @param {{
 *   repoRoot: string,
 *   expectedVersion: string,
 *   platform?: NodeJS.Platform,
 * }} options
 * @returns {{ path: string, version: string } | null}
 */
export function resolveElectronDist({ repoRoot, expectedVersion, platform = process.platform } = {}) {
  if (typeof expectedVersion !== "string" || expectedVersion.trim().length === 0) {
    throw new TypeError(
      "resolveElectronDist requires an expectedVersion (concrete version or declared range)",
    );
  }
  const { distPath, packageVersion, hasEntry } = inspectElectronDist({ repoRoot, platform });
  if (!hasEntry || packageVersion == null) {
    return null;
  }
  if (!electronVersionMatches(packageVersion, expectedVersion)) {
    return null;
  }
  return { path: distPath, version: packageVersion };
}

/**
 * Why `resolveElectronDist` returned `null`, for the build log.
 *
 * @param {{
 *   repoRoot: string,
 *   expectedVersion: string,
 *   platform?: NodeJS.Platform,
 * }} options
 * @returns {string}
 */
export function describeElectronDistUnavailable({
  repoRoot,
  expectedVersion,
  platform = process.platform,
} = {}) {
  if (typeof expectedVersion !== "string" || expectedVersion.trim().length === 0) {
    throw new TypeError(
      "describeElectronDistUnavailable requires an expectedVersion (concrete version or declared range)",
    );
  }
  const { packageVersion, entryName, hasEntry } = inspectElectronDist({ repoRoot, platform });
  if (packageVersion == null) {
    return "node_modules/electron/package.json is missing or declares no version";
  }
  if (!hasEntry) {
    return `no ${entryName} under node_modules/electron/dist`;
  }
  return `installed Electron ${packageVersion} does not satisfy declared ${expectedVersion}`;
}

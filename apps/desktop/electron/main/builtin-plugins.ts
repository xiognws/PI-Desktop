/**
 * Where this launch reads the plugins the build ships.
 *
 * A packaged build can run from a directory it does not own: the portable
 * target unpacks the app under the OS temporary directory, and every launch
 * gets a fresh random folder there. Host-core persists the directory it
 * reconciled against in the plugin registry, so a temporary source leaves rows
 * whose `path` a later launch, a temporary-directory cleanup, or a second
 * instance can delete while the row still reads `ready` — the plugin then looks
 * present in the UI and fails on use (ADR 0105 owns the reconciliation itself).
 *
 * Resolving through a stable mirror under the data directory keeps every
 * recorded path meaningful for the life of that version. A source that already
 * sits outside the temporary directory is used as-is, an existing mirror is
 * reused, and a mirror that cannot be written falls back to the source rather
 * than failing the launch.
 *
 * A source checkout needs that mirror for a second reason: the plugins it ships
 * live below `apps/desktop`, whose `"type": "module"` claims every `.js` file
 * under it. Most bundled plugins are CommonJS, so loading them from there makes
 * Node evaluate a `module.exports` main as an ES module — every plugin with a
 * `main.js` fails with "module is not defined in ES module scope", and a plugin
 * that `require()`s its own sibling files fails one level deeper. The mirror has
 * no package scope above it, which is exactly what a packaged build gives
 * plugins. Its content is fingerprinted, because a checkout is edited in place
 * and a stale mirror would hide every plugin edit.
 */
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

/** Written into a completed mirror: the app version, and for an edited-in-place
 *  checkout the source fingerprint it was mirrored from. */
export const BUILTIN_MIRROR_MARKER = ".pi-builtin-plugins";

const MIRROR_ROOT = join("plugins", "builtin");

/** True when `candidate` is `temp` itself or lives below it. */
export function isInsideTempDir(candidate: string, temp: string = tmpdir()): boolean {
  const root = resolve(temp);
  const target = resolve(candidate);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target === root || target.startsWith(prefix);
}

/**
 * True when a `package.json` above `dir` claims `"type": "module"` — the module
 * scope a source checkout's plugins inherit from `apps/desktop` without
 * declaring it themselves.
 */
export function inheritsForeignEsmScope(dir: string): boolean {
  for (let current = resolve(dir); ; current = dirname(current)) {
    const candidate = join(current, "package.json");
    if (existsSync(candidate)) {
      try {
        return JSON.parse(readFileSync(candidate, "utf8"))?.type === "module";
      } catch {
        // An unreadable package.json cannot claim a format for the plugins.
        return false;
      }
    }
    if (dirname(current) === current) return false;
  }
}

/**
 * Fingerprint of a mirrored source. A checkout is edited in place, so a mirror
 * keyed only by app version would keep serving plugin code the developer has
 * already changed.
 */
function sourceFingerprint(dir: string): string {
  const hash = createHash("sha1");
  const walk = (current: string, prefix: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : 1,
    );
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path, `${prefix}${entry.name}/`);
        continue;
      }
      const stat = statSync(path);
      hash.update(`${prefix}${entry.name}\0${stat.size}\0${Math.trunc(stat.mtimeMs)}\n`);
    }
  };
  walk(dir, "");
  return hash.digest("hex").slice(0, 16);
}

/** One directory per app version, so an upgrade mirrors once instead of always. */
export function builtinMirrorName(version: string): string {
  const safe = version
    .replace(/[^0-9A-Za-z._-]/g, "_")
    // A version string is not a path: `..` would escape the mirror root.
    .replace(/\.{2,}/g, "_")
    .replace(/^[._-]+/, "_");
  return safe.length > 0 ? safe : "unversioned";
}

export type StableBuiltinPluginsResult = {
  /** Directory to hand to host-core, or null when this build ships none. */
  dir: string | null;
  /** True when the returned directory is a mirror, not the shipped source. */
  mirrored: boolean;
};

/**
 * Resolve the bundled-plugin directory, mirroring a temporary source into
 * `<dataDir>/plugins/builtin/<version>` exactly once per version.
 *
 * The mirror is built in a staging directory and renamed into place, so a crash
 * or a second instance never observes a half-copied plugin set.
 */
export function ensureStableBuiltinPluginsDir({
  source,
  dataDir,
  version,
  temp = tmpdir(),
  onWarn,
}: {
  source: string | null;
  dataDir: string;
  version: string;
  temp?: string;
  onWarn?: (message: string, error: unknown) => void;
}): StableBuiltinPluginsResult {
  if (!source) return { dir: null, mirrored: false };
  const temporary = isInsideTempDir(source, temp);
  // A checkout's plugins also need the mirror: they live inside `apps/desktop`,
  // whose ESM package scope makes their CommonJS mains unloadable.
  if (!temporary && !inheritsForeignEsmScope(source)) return { dir: source, mirrored: false };
  // A packaged source is immutable between launches, so the version alone is
  // enough there. A checkout is edited in place and needs the fingerprint.
  const expectedMarker = temporary ? version : `${version} ${sourceFingerprint(source)}`;

  const root = join(dataDir, MIRROR_ROOT);
  const target = join(root, builtinMirrorName(version));
  const marker = join(target, BUILTIN_MIRROR_MARKER);
  try {
    if (existsSync(marker) && readFileSync(marker, "utf8").trim() === expectedMarker) {
      return { dir: target, mirrored: true };
    }
  } catch {
    // An unreadable marker is rebuilt below; the mirror is disposable.
  }

  const staging = join(root, `.staging-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(root, { recursive: true });
    rmSync(staging, { recursive: true, force: true });
    cpSync(source, staging, { recursive: true });
    writeFileSync(join(staging, BUILTIN_MIRROR_MARKER), expectedMarker, "utf8");
    rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
    return { dir: target, mirrored: true };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    onWarn?.(`could not mirror bundled plugins to ${target}; using ${source}`, error);
    return { dir: source, mirrored: false };
  }
}

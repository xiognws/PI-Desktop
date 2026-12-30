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
 */
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

/** Written into a completed mirror; its content is the app version it mirrors. */
export const BUILTIN_MIRROR_MARKER = ".pi-builtin-plugins";

const MIRROR_ROOT = join("plugins", "builtin");

/** True when `candidate` is `temp` itself or lives below it. */
export function isInsideTempDir(candidate: string, temp: string = tmpdir()): boolean {
  const root = resolve(temp);
  const target = resolve(candidate);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target === root || target.startsWith(prefix);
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
  if (!isInsideTempDir(source, temp)) return { dir: source, mirrored: false };

  const root = join(dataDir, MIRROR_ROOT);
  const target = join(root, builtinMirrorName(version));
  const marker = join(target, BUILTIN_MIRROR_MARKER);
  try {
    if (existsSync(marker) && readFileSync(marker, "utf8").trim() === version) {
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
    writeFileSync(join(staging, BUILTIN_MIRROR_MARKER), version, "utf8");
    rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
    return { dir: target, mirrored: true };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    onWarn?.(`could not mirror bundled plugins to ${target}; using ${source}`, error);
    return { dir: source, mirrored: false };
  }
}

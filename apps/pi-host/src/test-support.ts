import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let cached: boolean | undefined;

/**
 * Whether this process may create symlinks.
 *
 * Windows grants that only in Developer Mode or from an elevated shell, and the
 * containment scenarios these suites cover are meaningless without it, so probe
 * once and let the caller skip rather than fail on `EPERM`. The probe is
 * synchronous because vitest decides a skip while it collects the suite.
 */
export function canCreateSymlinks(): boolean {
  if (cached !== undefined) return cached;
  const dir = mkdtempSync(join(tmpdir(), "pi-host-symlink-"));
  try {
    writeFileSync(join(dir, "target"), "");
    symlinkSync(join(dir, "target"), join(dir, "link"));
    cached = true;
  } catch {
    cached = false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return cached;
}

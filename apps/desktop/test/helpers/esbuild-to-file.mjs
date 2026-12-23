import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * esbuild writes its bundle from a child process, and on some managed Windows
 * hosts a security product refuses that write (`Access is denied`) while the
 * test process may write the very same path. Every user-path suite that loads a
 * real renderer bundle hits this, and the failure reads as a broken suite
 * rather than as a blocked binary.
 *
 * So the bundle is produced in memory and written here. What the suite asserts
 * is unchanged: the same options, the same output paths, the same bytes.
 *
 * Usage, next to the existing require of the agent-runtime esbuild build:
 *
 *   const esbuild = createRequire(...)("esbuild");
 *   const build = buildToFile(esbuild);
 */
export function buildToFile(esbuild) {
  return async function build(options) {
    // `write: false` already means "hand me the bytes": nothing to write here.
    if (!options || options.write === false) return esbuild.build(options);
    const result = await esbuild.build({ ...options, write: false });
    for (const file of result.outputFiles ?? []) {
      mkdirSync(dirname(file.path), { recursive: true });
      writeFileSync(file.path, file.contents);
    }
    return result;
  };
}

/**
 * The walkthrough scripts must end when they are done — pass or fail.
 *
 * They spawn pi-autotest for a throwaway data dir. Stopping it used to be a
 * bare `service.kill()`, which on Windows ends only the direct child and
 * leaves the log fd open; a run that failed early printed its summary and then
 * sat there holding the terminal until someone killed it by hand. Both scripts
 * now go through `scripts/autotest-service.mjs` and exit explicitly.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const read = (...parts) => readFileSync(join(root, ...parts), "utf8");

const helper = read("scripts", "autotest-service.mjs");
const check = read("scripts", "autotest-ui-check.mjs");
const shots = read("scripts", "autotest-ui-shots.mjs");

test("both walkthroughs start and stop the service through the shared helper", () => {
  for (const [name, source] of [
    ["check", check],
    ["shots", shots],
  ]) {
    assert.match(source, /import \{ startService \} from '\.\/autotest-service\.mjs'/, `${name} imports`);
    assert.match(source, /startService\(\{/, `${name} starts`);
    assert.match(source, /started\.stop\(\)/, `${name} stops in finally`);
    // No script may go back to spawning the engine directly or to the bare kill.
    assert.doesNotMatch(source, /\bspawn\(/, `${name} spawns directly`);
    assert.doesNotMatch(source, /service\.kill\(\)/, `${name} kills only the child`);
  }
});

test("stopping takes the whole tree and closes the log handle", () => {
  // Windows: taskkill /T /F by pid, not a signal to the direct child.
  assert.match(helper, /execFileSync\('taskkill', \['\/pid', String\(pid\), '\/T', '\/F'\]/);
  assert.match(helper, /process\.platform === 'win32'/);
  // The log fd opened for the service's stdio is closed again.
  assert.match(helper, /closeSync\(logFd\)/);
  assert.match(helper, /openSync\(logPath, 'w'\)/);
  // Cleanup never throws: an already-dead child or closed fd is not an error.
  assert.match(helper, /catch \{\s*\/\/ already gone\s*\}/);
  assert.match(helper, /catch \{\s*\/\/ already closed\s*\}/);
});

test("a finished run exits instead of waiting on a lingering handle", () => {
  // check: summary returns the code and the chain exits with it.
  assert.match(check, /function summary\(\)[\s\S]*?return failures === 0 \? 0 : 1/);
  assert.match(check, /process\.exit\(summary\(\)\)/);
  assert.doesNotMatch(check, /process\.exitCode = failures === 0/);
  // shots: failure path exits at once.
  assert.match(shots, /SHOTS FAILED[\s\S]*?process\.exit\(1\)/);
  assert.doesNotMatch(shots, /process\.exitCode = 1/);
});

test("the helper's relative path resolves from the scripts directory", async () => {
  const module = await import(pathToFileURL(join(root, "scripts", "autotest-service.mjs")).href);
  assert.equal(typeof module.startService, "function");
  assert.equal(typeof module.stopService, "function");
  // stopService tolerates nothing being there (cleanup must not throw).
  assert.doesNotThrow(() => module.stopService(undefined, undefined));
});

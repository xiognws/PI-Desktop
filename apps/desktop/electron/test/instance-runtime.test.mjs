/**
 * Contract for running several clients over one data directory.
 *
 * What is pinned here:
 *   - runtime artefacts of a process live under `<dataDir>/runtime/<pid>`;
 *   - the leader lock survives a crash (a dead owner is taken over) and is
 *     respected while its owner is alive;
 *   - a launch no longer takes the single-instance lock, and a second launch no
 *     longer raises the first window;
 *   - the machine-wide resources (tray, global accelerators, scheduled poll,
 *     update check) are registered by the leader only;
 *   - each instance writes its own log files.
 *
 * Nothing here starts Electron: the election is a pure function over the file
 * system, and the wiring is asserted against the sources the boot path reads —
 * the same shape the other source-contract tests in this package use.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const instance = await import("../../electron/main/runtime/instance.ts");
const storageLock = await import("../../electron/main/storage/maintenance-lock.ts");
const { Logger } = await import("../../electron/main/logger.ts");

const tempDataDir = () => mkdtempSync(join(tmpdir(), "pi-instance-"));

/** CRLF-insensitive source so the regexes below survive a Windows checkout. */
function source(relativePath) {
  return readFileSync(new URL(relativePath, import.meta.url), "utf8").replace(
    /\r\n/g,
    "\n",
  );
}

function seedLock(dataDir, lock) {
  mkdirSync(join(dataDir, "runtime"), { recursive: true });
  writeFileSync(
    instance.leaderLockPath(dataDir),
    typeof lock === "string" ? lock : JSON.stringify(lock),
    "utf8",
  );
}

const OWN_START = "2026-11-30T10:00:00.000Z";

test("runtime files of one instance live under runtime/<pid>", () => {
  const dataDir = tempDataDir();
  try {
    assert.equal(instance.instanceRuntimeDir(dataDir, 4242), join(dataDir, "runtime", "4242"));
    assert.equal(
      instance.instanceRuntimeDir(dataDir),
      join(dataDir, "runtime", String(process.pid)),
    );
    assert.equal(instance.leaderLockPath(dataDir), join(dataDir, "runtime", "leader.lock"));

    const created = instance.ensureInstanceRuntimeDir(dataDir, 4242);
    assert.equal(created, join(dataDir, "runtime", "4242"));
    assert.equal(statSync(created).isDirectory(), true);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a lock left behind by a dead process is taken over", () => {
  const dataDir = tempDataDir();
  try {
    seedLock(dataDir, { pid: 9001, startedAt: "2026-01-01T00:00:00.000Z" });
    const election = instance.electLeaderInstance({
      dataDir,
      pid: 4242,
      startedAt: OWN_START,
      // The holder is gone: no process answers for that pid any more.
      alive: () => false,
    });
    assert.equal(election.leader, true);
    assert.deepEqual(instance.readLeaderLock(instance.leaderLockPath(dataDir)), {
      pid: 4242,
      startedAt: OWN_START,
    });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a lock whose owner is alive keeps the next instance a follower", () => {
  const dataDir = tempDataDir();
  try {
    const holder = { pid: 9001, startedAt: "2026-01-01T00:00:00.000Z" };
    seedLock(dataDir, holder);
    const election = instance.electLeaderInstance({
      dataDir,
      pid: 4242,
      startedAt: OWN_START,
      alive: (pid) => pid === holder.pid,
    });
    assert.equal(election.leader, false);
    assert.equal(election.lock?.pid, holder.pid);
    // A follower must not touch what it could not claim: the leader keeps its
    // start time, and with it its identity.
    assert.deepEqual(instance.readLeaderLock(instance.leaderLockPath(dataDir)), holder);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a lock that carries this pid from an earlier run is not this run's", () => {
  const dataDir = tempDataDir();
  try {
    // Windows recycles pids; the same number one boot later is a different
    // process, and the identity is the start time, not the pid.
    seedLock(dataDir, { pid: 4242, startedAt: "2026-01-01T00:00:00.000Z" });
    const election = instance.electLeaderInstance({
      dataDir,
      pid: 4242,
      startedAt: OWN_START,
      alive: () => true,
    });
    assert.equal(election.leader, true);
    assert.equal(
      instance.readLeaderLock(instance.leaderLockPath(dataDir))?.startedAt,
      OWN_START,
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("an unreadable lock is respected while fresh and taken over once abandoned", () => {
  const dataDir = tempDataDir();
  try {
    // A writer caught between `open` and `write`, or a truncated file from a
    // crash: readable again in a moment, or abandoned for good.
    seedLock(dataDir, "{ not a lock");
    const fresh = instance.electLeaderInstance({
      dataDir,
      pid: 4242,
      startedAt: OWN_START,
      alive: () => false,
    });
    assert.equal(fresh.leader, false);

    const abandoned = new Date(
      Date.now() - instance.UNREADABLE_LOCK_GRACE_MS - 1_000,
    );
    utimesSync(instance.leaderLockPath(dataDir), abandoned, abandoned);
    const taken = instance.electLeaderInstance({
      dataDir,
      pid: 4242,
      startedAt: OWN_START,
      alive: () => false,
    });
    assert.equal(taken.leader, true);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("releasing leadership leaves another instance's lock alone", () => {
  const dataDir = tempDataDir();
  try {
    seedLock(dataDir, { pid: 4242, startedAt: OWN_START });
    assert.equal(instance.releaseLeaderInstance({ dataDir, pid: 4242 }), true);
    assert.equal(existsSync(instance.leaderLockPath(dataDir)), false);

    seedLock(dataDir, { pid: 9001, startedAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(instance.releaseLeaderInstance({ dataDir, pid: 4242 }), false);
    assert.equal(
      instance.readLeaderLock(instance.leaderLockPath(dataDir))?.pid,
      9001,
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a default launch no longer takes the single-instance lock", () => {
  assert.equal(instance.instanceLaunchPolicy().singleInstanceLock, false);

  const installation = source("../main/installation.ts");
  // The policy is consulted, so flipping it back is a change to the tested
  // function rather than to a literal that no assertion covers.
  assert.match(installation, /singleInstanceRequired = instanceLaunchPolicy\(\)\.singleInstanceLock/);
  assert.doesNotMatch(installation, /singleInstanceRequired = !dataDirWasExplicit/);

  const entry = source("../main/entry.ts");
  assert.doesNotMatch(entry, /app\.on\("second-instance"/);
  // Storage preference lookup follows the explicit-directory flag, not the
  // (now absent) lock decision.
  assert.match(entry, /prepareStorage\(defaultDataDir, explicitDataDir\)/);

  const activation = source("../main/bootstrap/app-activation.ts");
  assert.doesNotMatch(activation, /app\.on\("second-instance"/);
  // macOS keeps its reasonable behaviour: a second activation restores a
  // window that has none.
  assert.match(activation, /app\.on\("activate", restoreMainWindow\)/);
});

test("a follower leaves the machine-wide resources to the leader", () => {
  const startup = source("../main/bootstrap/startup.ts");
  assert.match(startup, /if \(leader\) \{\n {6}createTray\(\);/);
  assert.match(startup, /if \(leader\) \{\n {6}scheduledRunner\.start\(\);/);
  assert.match(startup, /if \(leader\) \{\n {6}void updater/);

  const launcher = source("../main/bootstrap/launcher.ts");
  // Both process-wide accelerators: the plugin launcher and the window toggle.
  assert.equal(launcher.match(/if \(!isInstanceLeader\(\)\) return;/g)?.length, 2);

  const lifecycle = source("../main/bootstrap/app-lifecycle.ts");
  assert.match(lifecycle, /if \(!isInstanceLeader\(\)\) \{/);

  // A plugin's system-wide accelerator is the same kind of resource: the
  // leader's registration wins, and a follower reports it as unavailable
  // instead of fighting for the chord.
  const pluginServices = source("../main/services/plugin-services.ts");
  assert.match(pluginServices, /isInstanceLeader\(\) \? globalShortcut\.register/);
});

test("runtime slices of instances that are gone are pruned, live ones are kept", () => {
  const dataDir = tempDataDir();
  try {
    instance.ensureInstanceRuntimeDir(dataDir, 4242);
    instance.ensureInstanceRuntimeDir(dataDir, 9001);
    instance.ensureInstanceRuntimeDir(dataDir, 7777);
    const removed = instance.pruneInstanceRuntimeDirs(dataDir, {
      selfPid: 4242,
      // 9001 is gone, 7777 is a sibling that is still running.
      alive: (pid) => pid === 7777,
    });
    assert.deepEqual(removed, [9001]);
    assert.equal(existsSync(join(dataDir, "runtime", "9001")), false);
    assert.equal(existsSync(join(dataDir, "runtime", "4242")), true);
    assert.equal(existsSync(join(dataDir, "runtime", "7777")), true);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a queued storage move is run by one instance at a time", () => {
  const anchor = tempDataDir();
  try {
    // A move rewrites the pointer and relocates the data: two clients running
    // the same queued job would move the same files twice.
    const holder = storageLock.acquireStorageMaintenanceLock(anchor, {
      pid: 4242,
      alive: () => true,
    });
    assert.equal(holder?.pid, 4242);

    const contender = storageLock.acquireStorageMaintenanceLock(anchor, {
      pid: 9001,
      alive: (pid) => pid === 4242,
    });
    assert.equal(contender, null);

    // The holder crashed instead of finishing: the next launch takes it over.
    storageLock.releaseStorageMaintenanceLock(holder);
    writeFileSync(
      storageLock.storageMaintenanceLockPath(anchor),
      JSON.stringify({ pid: 5150, startedAt: "2026-01-01T00:00:00.000Z" }),
      "utf8",
    );
    const adopted = storageLock.acquireStorageMaintenanceLock(anchor, {
      pid: 9001,
      alive: () => false,
    });
    assert.equal(adopted?.pid, 9001);
    storageLock.releaseStorageMaintenanceLock(adopted);
    assert.equal(existsSync(storageLock.storageMaintenanceLockPath(anchor)), false);
  } finally {
    rmSync(anchor, { recursive: true, force: true });
  }
});

test("each instance logs into its own files", async () => {
  const dataDir = tempDataDir();
  try {
    new Logger(dataDir, "debug", { mirrorConsole: false, instanceId: "4242" }).app(
      "runtime",
      "info",
      "instance booted",
    );
    const explicit = join(dataDir, "logs", "app", "runtime-4242.log");
    assert.equal(existsSync(explicit), true);
    assert.equal(JSON.parse(readFileSync(explicit, "utf8")).message, "instance booted");

    // Default identity is the pid, which is the path the boot stream documents.
    new Logger(dataDir, "debug", { mirrorConsole: false }).app("runtime", "info", "pid default");
    assert.equal(
      existsSync(join(dataDir, "logs", "app", `runtime-${process.pid}.log`)),
      true,
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

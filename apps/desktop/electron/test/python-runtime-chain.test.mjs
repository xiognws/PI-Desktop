import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { resolvePythonRuntime, pythonEnv, pythonStrategyFromEnv } = await import(
  "../main/python-runtime.ts"
);

/*
 * Which Python the app runs.
 *
 * The order is a product decision, not an implementation detail: a customer's own
 * interpreter knows their libraries, and the tree we ship exists so a machine
 * without Python still works. These cases pin the order, the capability gate that
 * keeps a bare `python` from replacing a working bundle, and the environment each
 * kind of interpreter needs.
 */

const isWin = process.platform === "win32";
const exeName = isWin ? "python.exe" : "bin/python3";
const venvExe = isWin ? "Scripts/python.exe" : "bin/python3";

function fixture({ bundled = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "py-chain-"));
  const dataDir = join(root, "data");
  const resources = join(root, "resources");
  const bundledPath = join(resources, "python");
  // An install built without `resources/python` has no tree at all — the case a
  // customer sees when the packaging config does not ship an interpreter.
  if (bundled) {
    mkdirSync(join(bundledPath, "runtime"), { recursive: true });
    writeFileSync(join(bundledPath, "runtime", exeName), "");
    mkdirSync(join(bundledPath, "site-packages"), { recursive: true });
    writeFileSync(
      join(bundledPath, "MANIFEST.json"),
      JSON.stringify({ schemaVersion: 1, python: "3.12.13", platform: "win32", wheels: [], files: [] }),
    );
  }
  const systemBin = join(root, "bin");
  mkdirSync(systemBin, { recursive: true });
  writeFileSync(join(systemBin, isWin ? "python.exe" : "python3"), "");
  return {
    root,
    dataDir,
    resources,
    bundled: bundledPath,
    systemExe: join(systemBin, isWin ? "python.exe" : "python3"),
    env: { PATH: systemBin },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeVenv(dataDir, version = "3.12") {
  const venv = join(dataDir, "python", "venv");
  mkdirSync(join(venv, isWin ? "Scripts" : "bin"), { recursive: true });
  const exe = join(venv, venvExe);
  writeFileSync(exe, "");
  return { venv, exe, version };
}

test("picking the shipped interpreter keeps its home, libraries and extras", () => {
  const fx = fixture();
  const previous = process.env.PI_DESKTOP_PYTHON_EXTRAS;
  try {
    const extras = join(fx.root, "win-unpacked", "python-extras", "site-packages");
    mkdirSync(extras, { recursive: true });
    process.env.PI_DESKTOP_PYTHON_EXTRAS = extras;
    const bundledExe = join(fx.bundled, "runtime", exeName);

    // Settings stores an interpreter path, so "use the built-in one" arrives here
    // as an ordinary preferred path. It must resolve to the bundle itself, not to
    // an anonymous user interpreter: a user path gets no PYTHONHOME, no pinned
    // libraries and no extras folder.
    const runtime = resolvePythonRuntime({
      dataDir: fx.dataDir,
      resourcesPath: fx.resources,
      env: { PATH: "" },
      preferred: bundledExe,
      probe: () => "3.12",
      canRunTools: () => true,
    });
    assert.equal(runtime.state, "present");
    assert.equal(runtime.runtime.source, "bundled");
    assert.equal(runtime.runtime.home, join(fx.bundled, "runtime"));
    assert.equal(runtime.runtime.sitePackages, join(fx.bundled, "site-packages"));

    const entries = String(pythonEnv(runtime.runtime, []).PYTHONPATH).split(
      process.platform === "win32" ? ";" : ":",
    );
    assert.ok(entries.includes(extras), `the extras folder must stay on the path: ${entries}`);
  } finally {
    if (previous === undefined) delete process.env.PI_DESKTOP_PYTHON_EXTRAS;
    else process.env.PI_DESKTOP_PYTHON_EXTRAS = previous;
    fx.cleanup();
  }
});

test("an explicit path wins over everything", () => {
  const fx = fixture();
  try {
    const runtime = resolvePythonRuntime({
      dataDir: fx.dataDir,
      resourcesPath: fx.resources,
      env: { ...fx.env, PI_DESKTOP_PYTHON: fx.systemExe },
      probe: () => "3.13",
      canRunTools: () => true,
    });
    assert.equal(runtime.state, "present");
    assert.equal(runtime.runtime.source, "explicit");
    assert.equal(runtime.runtime.executable, fx.systemExe);
    // 3.13 cannot load the 3.12 wheels we ship, so the library dir stays empty.
    assert.equal(runtime.runtime.sitePackages, "");
    assert.equal(runtime.runtime.home, "");
  } finally {
    fx.cleanup();
  }
});

test("a venv the user owns beside the data beats the system Python and the bundle", () => {
  const fx = fixture();
  try {
    const venv = makeVenv(fx.dataDir);
    const runtime = resolvePythonRuntime({
      dataDir: fx.dataDir,
      resourcesPath: fx.resources,
      env: fx.env,
      probe: (executable) => (executable === venv.exe ? "3.12" : "3.11"),
      canRunTools: () => true,
    });
    assert.equal(runtime.runtime.source, "user-venv");
    assert.equal(runtime.runtime.executable, venv.exe);
    // Same 3.12 line as the bundle, so the bundled libraries are usable.
    assert.equal(runtime.runtime.sitePackages, join(fx.bundled, "site-packages"));
  } finally {
    fx.cleanup();
  }
});

test("the system Python is used only when it can already import the document libraries", () => {
  const fx = fixture();
  try {
    const usable = resolvePythonRuntime({
      dataDir: fx.dataDir,
      resourcesPath: fx.resources,
      env: fx.env,
      probe: () => "3.12",
      canRunTools: () => true,
    });
    assert.equal(usable.runtime.source, "system");

    const bare = resolvePythonRuntime({
      dataDir: fx.dataDir,
      resourcesPath: fx.resources,
      env: fx.env,
      probe: () => "3.12",
      canRunTools: () => false,
    });
    assert.equal(bare.runtime.source, "bundled", "a bare python must not replace the bundle");
    assert.equal(bare.runtime.home, join(fx.bundled, "runtime"));
  } finally {
    fx.cleanup();
  }
});

test("too old or not CPython is skipped", () => {
  const fx = fixture();
  try {
    for (const version of ["2.7", "3.9", undefined]) {
      const runtime = resolvePythonRuntime({
        dataDir: fx.dataDir,
        resourcesPath: fx.resources,
        env: fx.env,
        probe: () => version,
        canRunTools: () => true,
      });
      assert.equal(runtime.runtime.source, "bundled", `version ${version} should be skipped`);
    }
  } finally {
    fx.cleanup();
  }
});

test("strategy=bundled ignores the venv and the PATH", () => {
  const fx = fixture();
  try {
    makeVenv(fx.dataDir);
    const runtime = resolvePythonRuntime({
      dataDir: fx.dataDir,
      resourcesPath: fx.resources,
      env: fx.env,
      strategy: "bundled",
      probe: () => "3.12",
      canRunTools: () => true,
    });
    assert.equal(runtime.runtime.source, "bundled");
  } finally {
    fx.cleanup();
  }
});

test("strategy=system fails loudly instead of silently using the bundle", () => {
  const fx = fixture();
  try {
    const runtime = resolvePythonRuntime({
      dataDir: fx.dataDir,
      resourcesPath: fx.resources,
      env: { PATH: "" },
      strategy: "system",
      probe: () => "3.12",
      canRunTools: () => true,
    });
    assert.equal(runtime.state, "missing");
  } finally {
    fx.cleanup();
  }
});

test("a bundle-less install honours the interpreter chosen in Settings, even under strategy=bundled", () => {
  // The package that ships no `resources/python` has exactly one way to get an
  // interpreter: the path stored by Settings → System → Python interpreter. A
  // strategy of `bundled` used to discard it and report "no Python found", so the
  // setting silently did nothing on the installs that needed it most.
  const fx = fixture({ bundled: false });
  try {
    const runtime = resolvePythonRuntime({
      dataDir: fx.dataDir,
      resourcesPath: fx.resources,
      // Keep the module-relative candidates out of the picture: a development
      // checkout has its own `resources/python`, and this case is about an install
      // that has none.
      moduleDir: join(fx.root, "module"),
      env: { PATH: "" },
      strategy: "bundled",
      preferred: fx.systemExe,
      probe: () => "3.12",
      canRunTools: () => true,
    });
    assert.equal(runtime.state, "present");
    assert.equal(runtime.runtime.source, "settings");
    assert.equal(runtime.runtime.executable, fx.systemExe);
    // Nothing shipped, so nothing may be borrowed from a bundle that is not there.
    assert.equal(runtime.runtime.home, "");
    assert.equal(runtime.runtime.sitePackages, "");
  } finally {
    fx.cleanup();
  }
});

test("strategy=bundled still keeps the shipped interpreter when one exists", () => {
  // The other half of the same rule: the setting is a fallback for a missing
  // bundle, not an override of a present one.
  const fx = fixture();
  try {
    const runtime = resolvePythonRuntime({
      dataDir: fx.dataDir,
      resourcesPath: fx.resources,
      moduleDir: join(fx.root, "module"),
      env: { PATH: "" },
      strategy: "bundled",
      preferred: fx.systemExe,
      probe: () => "3.12",
      canRunTools: () => true,
    });
    assert.equal(runtime.state, "present");
    assert.notEqual(runtime.runtime.source, "settings");
    assert.equal(runtime.runtime.source, "bundled");
    assert.equal(runtime.runtime.executable, join(fx.bundled, "runtime", exeName));
  } finally {
    fx.cleanup();
  }
});

test("the environment matches the interpreter kind", () => {
  const bundled = {
    root: "R",
    executable: "R/runtime/python.exe",
    home: "R/runtime",
    sitePackages: "R/site-packages",
    source: "bundled",
    assetsRoot: "R",
  };
  const bundledEnv = pythonEnv(bundled, ["D/python-site"]);
  assert.equal(bundledEnv.PYTHONHOME, "R/runtime");
  assert.equal(bundledEnv.PYTHONNOUSERSITE, "1");
  assert.match(bundledEnv.PYTHONPATH, /python-site/);
  assert.ok(bundledEnv.PYTHONPATH.indexOf("python-site") < bundledEnv.PYTHONPATH.indexOf("site-packages"));

  const system = {
    root: "sys",
    executable: "sys/python.exe",
    home: "",
    sitePackages: "",
    source: "system",
    assetsRoot: "R",
  };
  const systemEnv = pythonEnv(system, ["D/python-site"]);
  // Setting PYTHONHOME on an interpreter that owns its prefix breaks it, and
  // hiding the user site would discard the libraries that made it worth choosing.
  assert.equal(systemEnv.PYTHONHOME, undefined);
  assert.equal(systemEnv.PYTHONNOUSERSITE, undefined);
  assert.equal(systemEnv.PYTHONPATH, "D/python-site");
});

test("the strategy variable has three understood values", () => {
  assert.equal(pythonStrategyFromEnv({ PI_PYTHON_STRATEGY: "bundled" }), "bundled");
  assert.equal(pythonStrategyFromEnv({ PI_PYTHON_STRATEGY: "SYSTEM" }), "system");
  assert.equal(pythonStrategyFromEnv({ PI_PYTHON_STRATEGY: "nonsense" }), "auto");
  assert.equal(pythonStrategyFromEnv({}), "auto");
});

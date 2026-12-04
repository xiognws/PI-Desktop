import {
  readAppSourceSync,
  readMainModuleSync,
  readMainSourceSync,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ARCH_MISMATCH_STATUS,
  detectRuntimeArch,
  normalizeMachineArch,
} from "../electron/main/host-boot-diagnostics.ts";

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(desktopRoot, "../..");
const read = (rel) => readFileSync(join(desktopRoot, rel), "utf8");
const mainSrc = readMainSourceSync();
const lifecycleSrc = readMainModuleSync("runtime/lifecycle.ts");
const hostSrc = read("electron/main/host-process.ts");
const appSrc = readAppSourceSync();
const enSrc = readFileSync(join(repoRoot, "packages/i18n/src/locales/en/index.ts"), "utf8");
const zhSrc = readFileSync(join(repoRoot, "packages/i18n/src/locales/zh-CN/index.ts"), "utf8");

test("machine architectures normalise to Node's arch names", () => {
  assert.equal(normalizeMachineArch("x86_64"), "x64");
  assert.equal(normalizeMachineArch("AMD64"), "x64");
  assert.equal(normalizeMachineArch("aarch64"), "arm64");
  assert.equal(normalizeMachineArch("arm64"), "arm64");
  assert.equal(normalizeMachineArch("i686"), "ia32");
});

test("an Intel build under Rosetta is a mismatch; native builds are not", () => {
  const rosetta = detectRuntimeArch({
    platform: "darwin",
    processArch: "x64",
    machine: "x86_64",
    darwinTranslated: true,
  });
  assert.deepEqual(rosetta, {
    platform: "darwin",
    processArch: "x64",
    machineArch: "arm64",
    mismatch: true,
  });
  assert.equal(
    detectRuntimeArch({
      platform: "darwin",
      processArch: "x64",
      machine: "x86_64",
      darwinTranslated: false,
    }).mismatch,
    false,
  );
  assert.equal(
    detectRuntimeArch({
      platform: "darwin",
      processArch: "arm64",
      machine: "arm64",
      darwinTranslated: false,
    }).mismatch,
    false,
  );
  assert.equal(
    detectRuntimeArch({ platform: "linux", processArch: "x64", machine: "aarch64" }).mismatch,
    true,
  );
  assert.equal(
    detectRuntimeArch({ platform: "win32", processArch: "x64", machine: "x86_64" }).mismatch,
    false,
  );
  assert.equal(ARCH_MISMATCH_STATUS, "ARCH_MISMATCH");
});

test("host-process names only the packaged glibc floor", () => {
  // The transport lives in @pi-workspace/host-runtime; the desktop only names
  // the refusals it can phrase, through the injected failure diagnosis. A data
  // directory written by a newer build is not one of them any more: host-core
  // opens it, because every schema step is additive.
  const body = hostSrc.slice(hostSrc.indexOf("export function diagnoseHostFailure("));
  assert.match(body, /glibcMissingSymbol\(lastStderr\)/);
  assert.doesNotMatch(body, /schema/i);
  assert.doesNotMatch(hostSrc, /DB_SCHEMA_TOO_NEW|parseSchemaTooNew|DbSchemaTooNewError/);
  assert.match(hostSrc, /diagnoseFailure: diagnoseHostFailure,/);
});

test("main stops restarting only on the glibc floor", () => {
  // The restart policy lives in the shared RuntimeSupervisor; main names the one
  // unrecoverable refusal it can phrase, and pushes the architecture hint.
  const fatal = lifecycleSrc.slice(
    lifecycleSrc.indexOf("const fatalStatusFor ="),
    lifecycleSrc.indexOf("const supervisor = new RuntimeSupervisor("),
  );
  assert.match(fatal, /isGlibcUnsupportedError\(error\)/);
  assert.doesNotMatch(fatal, /schema/i);
  assert.match(
    lifecycleSrc,
    /isUnrecoverable: \(error\) => isGlibcUnsupportedError\(error\),/,
  );
  const boot = lifecycleSrc.slice(lifecycleSrc.indexOf("const bootHostStatus ="));
  assert.doesNotMatch(boot, /schema/);
  assert.match(boot, /status\.archMismatch = \{/);
  assert.match(mainSrc, /sendToRenderer\(IPC\.event\.hostStatus, bootHostStatus\(bootError\)\);/);
});

test("the renderer phrases the notices it still has, in every locale", () => {
  assert.doesNotMatch(appSrc, /DB_SCHEMA_TOO_NEW|dbSchemaTooNew/);
  assert.match(appSrc, /if \(status\.archMismatch\) setArchMismatch\(status\.archMismatch\);/);
  assert.match(appSrc, /t\("status\.archMismatch", \{/);
  assert.match(appSrc, /status\.archNames\.\$\{archMismatch\.platform\}\.\$\{archMismatch\.processArch\}/);
  for (const src of [enSrc, zhSrc]) {
    assert.doesNotMatch(src, /dbSchemaTooNew/);
    assert.match(src, /unsupportedGlibc:/);
    assert.match(src, /archMismatch:\s*"[^"]*\{\{buildArch\}\}[^"]*\{\{machineArch\}\}/);
    assert.match(src, /dismissArchMismatch: "/);
    assert.match(src, /darwin: \{ x64: "Intel", arm64: "Apple Silicon" \}/);
  }
});

/**
 * G2 (ADR 0434) — the sandbox is a setting a user can reach.
 *
 * The host could already contain a tool call; nothing let a user ask for it. These checks
 * hold the chain a person actually walks: the shared type carries the three values, the
 * Execution card offers them through the settings primitive, the host validates and
 * normalises what arrives, and every locale can name the choice it renders.
 *
 * The reason this is a test at all: a setting the shell does not write and the host does
 * not read looks identical to a feature, in review and in a screenshot.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [settingsType, page, hostRpc, sandbox] = await Promise.all([
  read("../../../packages/shared/src/types/settings.ts"),
  read("../src/features/settings/pages/AgentBehaviorSettings.tsx"),
  read("../../../crates/host-core/src/rpc/mod.rs"),
  read("../../../crates/host-core/src/tools/containment/sandbox.rs"),
]);

const LOCALES = ["en", "zh-CN", "zh-TW", "de", "es", "fr", "ko", "pt-BR", "tr"];
const KEYS = [
  "toolSandbox",
  "toolSandboxDesc",
  "toolSandboxOff",
  "toolSandboxContainer",
  "toolSandboxRestricted",
];

test("the shared contract carries exactly the three documented choices", () => {
  assert.match(
    settingsType,
    /toolSandbox\?: "off" \| "container" \| "restricted";/,
    "the setting is a three-value choice, not a boolean",
  );
});

test("the Execution card offers the choice through the settings primitive", () => {
  assert.match(page, /title=\{t\("settings\.toolSandbox"\)\}/);
  assert.match(page, /description=\{t\("settings\.toolSandboxDesc"\)\}/);
  // A settings dropdown is SettingsMenuSelect; a native select is a spec violation.
  assert.match(page, /<SettingsMenuSelect[\s\S]*?value=\{settings\.toolSandbox \?\? "off"\}/);
  for (const value of ["off", "container", "restricted"]) {
    assert.match(page, new RegExp(`\\{ id: "${value}"`), `no option for ${value}`);
  }
  assert.match(page, /saveSettings\(\{ toolSandbox: value as AppSettings\["toolSandbox"\] \}\)/);
});

test("the host validates the value and normalises it to a documented default", () => {
  assert.match(hostRpc, /toolSandbox must be off, container or restricted/);
  assert.match(hostRpc, /matches!\(value, "off" \| "container" \| "restricted"\)/);
  assert.match(hostRpc, /object\.insert\("toolSandbox"\.into\(\), Value::String\("off"\.into\(\)\)\)/);
  // The choice has to reach the layer that makes the decision.
  assert.match(hostRpc, /sandbox::configure\(&settings\)/);
});

test("the default is off, so nothing is contained until somebody asks", () => {
  assert.match(hostRpc, /"toolSandbox": "off"/);
  assert.match(sandbox, /CONFIGURED\.get_or_init\(\|\| std::sync::RwLock::new\(SandboxPolicy::Off\)\)/);
});

test("every locale can name the choice and its three values", async () => {
  for (const locale of LOCALES) {
    const text = await read(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    for (const key of KEYS) {
      assert.match(
        text,
        new RegExp(`"?${key}"?:\\s*"`),
        `${locale} is missing ${key}`,
      );
    }
  }
});

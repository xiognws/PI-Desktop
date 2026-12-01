/**
 * G5 slice three — the settings surface for user hooks (ADR 0431).
 *
 * Trust is the only thing that makes a hook run, so it has to be grantable by a
 * person looking at the command. These checks hold the chain together: the
 * channel exists, the digest is validated before the host is asked, the renderer
 * cannot run a hook, and every locale can explain the switch.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [protocol, ipc, api, section, page, settingsCss, hostHooks] = await Promise.all([
  read("../../../packages/shared/src/protocol.ts"),
  read("../electron/main/ipc/hooks-ipc.ts"),
  read("../src/lib/api.ts"),
  read("../src/features/settings/user-hooks/UserHooksSection.tsx"),
  read("../src/features/settings/pages/AgentBehaviorSettings.tsx"),
  read("../src/styles/settings.css"),
  read("../../../crates/host-core/src/hooks.rs"),
]);

const LOCALES = ["en", "zh-CN", "zh-TW", "de", "es", "fr", "ko", "pt-BR", "tr"];
const KEYS = [
  "userHooks",
  "userHooksCaption",
  "userHooksLoading",
  "userHooksEmpty",
  "userHooksFailed",
  "userHooksUntrusted",
  "userHooksTrusted",
  "userHooksTrustLabel",
  "userHooksTrustNote",
];

test("three channels exist and name their purpose", () => {
  assert.match(protocol, /hooksList: "pi-desktop\/hooks\/list"/);
  assert.match(protocol, /hooksTrust: "pi-desktop\/hooks\/trust"/);
  assert.match(protocol, /hooksUntrust: "pi-desktop\/hooks\/untrust"/);
});

test("a malformed digest is refused before the host is asked", () => {
  // Anything that is not a hex digest would be stored and match nothing, which
  // reads as "trust that does not work".
  assert.match(ipc, /const HASH = \/\^\[0-9a-f\]\{8,128\}\$\//);
  assert.equal(ipc.match(/if \(!HASH\.test\(digest\)\) throw new Error\("invalid hook hash"\);/g).length, 2);
  // Validation comes before the host is looked up in both handlers.
  const trustHandler = ipc.slice(ipc.indexOf("hooksTrust"));
  assert.ok(trustHandler.indexOf("invalid hook hash") < trustHandler.indexOf("getHost()"));
});

test("the channel can only add or remove trust, never run a hook", () => {
  assert.doesNotMatch(ipc, /\.call\("tools\.execute"/);
  assert.doesNotMatch(ipc, /\.call\("hooks\.run"/);
  assert.match(ipc, /host\.call\("hooks\.trust", \{ hash: digest \}\)/);
  assert.match(ipc, /host\.call\("hooks\.untrust", \{ hash: digest \}\)/);
});

test("the renderer lists, trusts and untrusts through the API", () => {
  assert.match(api, /listHooks: \(\) =>/);
  assert.match(api, /trustHook: \(hash: string\) =>/);
  assert.match(api, /untrustHook: \(hash: string\) =>/);
  assert.match(api, /invoke<\{ hooks: UserHookRow\[\] \}>\(IPC\.invoke\.hooksList\)/);
});

test("the section shows the command, the digest and one switch", () => {
  assert.match(section, /api\.listHooks\(\)/);
  assert.match(section, /description=\{`\$\{row\.action\} · \$\{shortHookHash\(row\.hash\)\}`\}/);
  assert.match(section, /checked=\{row\.trusted\}/);
  // Trusting and untrusting are the only two writes, and the row's state picks one.
  assert.match(section, /if \(row\.trusted\) await api\.untrustHook\(row\.hash\);/);
  assert.match(section, /else await api\.trustHook\(row\.hash\);/);
  // A failure to read hooks must not look like "no hooks configured".
  assert.match(section, /role="alert"/);
  assert.match(section, /settings-user-hook-danger/);
  assert.match(section, /t\("settings\.userHooksTrustNote"\)/);
});

test("the section is reachable from the Agent settings page", () => {
  assert.match(page, /import \{ UserHooksSection \} from "\.\.\/user-hooks\/UserHooksSection";/);
  assert.match(page, /<UserHooksSection \/>/);
});

test("every shipped locale can explain the switch", async () => {
  for (const locale of LOCALES) {
    const source = await read(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    for (const key of KEYS) {
      assert.ok(
        source.includes(`${key}:`) || source.includes(`"${key}":`),
        `${locale} is missing settings.${key}`,
      );
    }
  }
});

test("the host is the side that decides, and it decides on the text", () => {
  // Trust is compared against a hash of the hook's own identity, not a name.
  assert.match(hostHooks, /pub fn trust_hash\(identity: &str\) -> String/);
  // The identity is the event, the matcher and the action — a command or a URL,
  // never the hook's position in the settings file.
  assert.match(hostHooks, /self\.matcher\.trim\(\),\s*self\.action\(\)\.trim\(\)/);
  assert.match(hostHooks, /if !trusted_hashes\.iter\(\)\.any\(\|known\| known == &hash\)/);
});

test("a hook row is styled so the switch has a readable subject", () => {
  assert.match(settingsCss, /\.settings-user-hook-toggle \{/);
  assert.match(settingsCss, /\.settings-user-hook-danger \{/);
});

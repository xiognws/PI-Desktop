/**
 * One account, one client identity, one refresh.
 *
 * The gateway is one process among several that can hold the same WorkBuddy
 * sign-in: a second DSH window, the standalone bridge, the plugin's own CLI.
 * Three things follow, and all three are about not looking — or behaving — like
 * something the vendor did not ship:
 *
 * - every request the process makes describes the client that is installed, so
 *   a catalog read cannot claim build 2.63.2 while the chat beside it claims
 *   5.12.3;
 * - the refresh token is spent once. The upstream rotates it on use, so two
 *   processes refreshing at the same moment means one of them presents a token
 *   that has already been spent — which is both a failed request and exactly
 *   the shape abuse control looks for;
 * - the refresh window the sign-in file states survives a refresh, because it
 *   is the only field separating "the access token lapsed" from "the session is
 *   dead", and the answer to the second is a fresh login.
 *
 * Real files throughout; the upstream is a `fetch` stub, never the network.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const core = require("../resources/in-app-providers/workbuddy/core.cjs");

const VARIANT = core.WORKBUDDY_VARIANTS[0];
const MINUTE = 60_000;

/** Exchange `fetch` for a stub while `body` runs. */
async function withFetch(stub, body) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers ?? {}, body: init.body });
    return await stub(String(url), init);
  };
  try {
    return await body(calls);
  } finally {
    globalThis.fetch = original;
  }
}

function envelope(data) {
  return new Response(JSON.stringify({ code: 0, msg: "ok", data }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * A scratch home whose client install reports `version`.
 *
 * `cliVersion` writes the CLI manifest the install ships beside the payload —
 * `resources\app.asar.unpacked\cli\package.json` — which is where the
 * User-Agent's `CLI/<version>` segment comes from. Omitting it models an
 * install whose manifest is unreadable, not one without a CLI.
 *
 * The install looks like a 5.12 one: a launcher at the root and the Electron
 * payload beside its `resources\app.asar` one directory deeper.
 */
function scratchApp(version = "5.12.3", { cliVersion } = {}) {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-identity-"));
  writeFileSync(join(root, "WorkBuddy.exe"), "");
  const payloadRoot = join(root, "versions", version);
  mkdirSync(join(payloadRoot, "resources", "app"), { recursive: true });
  writeFileSync(join(payloadRoot, "resources", "app", "package.json"), JSON.stringify({ version }));
  writeFileSync(join(payloadRoot, "resources", "app.asar"), "");
  writeFileSync(join(payloadRoot, "WorkBuddy-app.exe"), "");
  if (cliVersion !== undefined) {
    const cli = join(payloadRoot, "resources", "app.asar.unpacked", "cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "package.json"), JSON.stringify({ name: "@genie/agent-cli", version: cliVersion }));
  }
  return { root, bin: join(payloadRoot, "WorkBuddy-app.exe") };
}

/** Run `body` with the gateway configured for `bin` and its own home. */
async function withInstall(install, body) {
  const previousBin = process.env.WORKBUDDY_ELECTRON_BIN;
  const previousHome = process.env.PI_WORKBUDDY_HOME;
  process.env.WORKBUDDY_ELECTRON_BIN = install.bin;
  process.env.PI_WORKBUDDY_HOME = join(install.root, "home");
  mkdirSync(process.env.PI_WORKBUDDY_HOME, { recursive: true });
  try {
    return await body();
  } finally {
    if (previousBin === undefined) delete process.env.WORKBUDDY_ELECTRON_BIN;
    else process.env.WORKBUDDY_ELECTRON_BIN = previousBin;
    if (previousHome === undefined) delete process.env.PI_WORKBUDDY_HOME;
    else process.env.PI_WORKBUDDY_HOME = previousHome;
  }
}

const CN_CREDENTIAL = {
  accessToken: "at-1",
  refreshToken: "rt-1",
  expiresAtMs: Date.now() - MINUTE,
  refreshExpiresAtMs: Date.now() + 30 * 24 * 60 * MINUTE,
  domain: "codebuddy.cn",
  uid: "u1",
  source: "desktop",
};

test("the catalog, badge, refresh and billing reads all describe the installed client", async () => {
  const install = scratchApp("5.12.3");
  await withInstall(install, async () => {
    const client = new core.WorkBuddyUpstreamClient();
    const userAgent = await client.clientUserAgent("cn");
    assert.equal(
      userAgent,
      "WorkBuddy/5.12.3 WorkBuddy/5.12.3 CLI/",
      "the version comes from the install, and the CLI segment is always announced",
    );

    // The catalog is read for its request, not its contents: a row still needs
    // the token ceilings the parser requires, or the parse throws before any
    // assertion runs.
    const row = { id: "hy3", name: "Hy3", maxInputTokens: 192_000, maxOutputTokens: 16_000 };
    const agents = [{ name: "cli", models: ["hy3"] }];
    await withFetch(
      async (url) =>
        url.endsWith("/v3/config")
          ? envelope({ agents, models: [row] })
          : url.includes("/token/refresh")
            ? envelope({ accessToken: "at-2", refreshToken: "rt-2", expiresIn: 3600 })
            : envelope({ models: [] }),
      async (calls) => {
        await client.fetchModels(CN_CREDENTIAL);
        await client.fetchPromoBadges(CN_CREDENTIAL);
        await client.refreshToken(CN_CREDENTIAL);
        const seen = calls.map((call) => new URL(call.url).pathname).join(" ");
        assert.match(seen, /v3\/config/u, "the catalog was fetched");
        assert.match(seen, /console\/enterprises/u, "the badge read was fetched");
        assert.match(seen, /token\/refresh/u, "the refresh was sent");
        for (const call of calls) {
          assert.equal(
            call.headers["User-Agent"],
            userAgent,
            `${new URL(call.url).pathname} described a client other than the installed one`,
          );
        }
      },
    );
  });
});

test("a billing read carries an identity at all", async () => {
  const install = scratchApp("5.12.3");
  await withInstall(install, async () => {
    const client = new core.WorkBuddyUpstreamClient();
    await withFetch(
      async () => envelope({ Response: { Data: { Accounts: [] } } }),
      async (calls) => {
        await client.fetchCredits({ ...CN_CREDENTIAL, enterpriseId: undefined });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].headers["User-Agent"], "WorkBuddy/5.12.3 WorkBuddy/5.12.3 CLI/");
      },
    );
  });
});

test("with no readable install the previous constant still answers", async () => {
  const install = scratchApp("5.12.3");
  await withInstall({ root: install.root, bin: join(install.root, "nowhere.exe") }, async () => {
    const client = new core.WorkBuddyUpstreamClient();
    // Nothing in the install, so the identity falls back rather than throwing.
    assert.match(await client.clientUserAgent("cn"), /^(WorkBuddy|CLI)\//u);
  });
});

test("the CLI segment carries the version the install ships", async () => {
  const install = scratchApp("5.12.3", { cliVersion: "2.181.0" });
  await withInstall(install, async () => {
    const client = new core.WorkBuddyUpstreamClient();
    assert.equal(
      await client.clientUserAgent("cn"),
      "WorkBuddy/5.12.3 WorkBuddy/5.12.3 CLI/2.181.0",
      "an install that states its CLI version has it announced",
    );
  });
});

/**
 * The segment is the roster switch, not decoration.
 *
 * The CN product config answers with the desktop app's agent roster unless the
 * request says it is the CLI, and that roster has no `cli` agent — so a UA
 * without the segment fails the catalog parse outright. An install whose CLI
 * manifest cannot be read must still announce itself as the CLI.
 */
test("an unreadable CLI manifest still announces the CLI", async () => {
  const install = scratchApp("5.11.4");
  await withInstall(install, async () => {
    const client = new core.WorkBuddyUpstreamClient();
    assert.equal(
      await client.clientUserAgent("cn"),
      "WorkBuddy/5.11.4 WorkBuddy/5.11.4 CLI/",
      "no version to state, but the segment that selects the roster is there",
    );
  });
});

test("a flat 5.11 install answers with its CLI version too", async () => {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-flat-identity-"));
  const installRoot = join(root, "WorkBuddy");
  mkdirSync(join(installRoot, "resources", "app"), { recursive: true });
  writeFileSync(join(installRoot, "resources", "app", "package.json"), JSON.stringify({ version: "5.11.4" }));
  writeFileSync(join(installRoot, "resources", "app.asar"), "");
  writeFileSync(join(installRoot, "WorkBuddy.exe"), "");
  const cli = join(installRoot, "resources", "app.asar.unpacked", "cli");
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, "package.json"), JSON.stringify({ version: "1.99.0" }));

  await withInstall({ root: installRoot, bin: join(installRoot, "WorkBuddy.exe") }, async () => {
    const client = new core.WorkBuddyUpstreamClient();
    assert.equal(
      await client.clientUserAgent("cn"),
      "WorkBuddy/5.11.4 WorkBuddy/5.11.4 CLI/1.99.0",
      "the pre-5.12 layout keeps the manifest beside the app, not under versions",
    );
  });
});

/** A store over scratch files with a refresh that records and rotates. */
function storeWith(dir, { onRefresh } = {}) {
  const own = join(dir, "own-auth.json");
  const desktop = join(dir, "workbuddy-desktop.info");
  const refreshes = [];
  const store = new core.WorkBuddyCredentialStore({
    variant: VARIANT,
    ownPath: own,
    desktopPath: desktop,
    refreshMarginMs: 5 * MINUTE,
    refresh: async (credential) => {
      refreshes.push(credential.refreshToken);
      if (onRefresh !== undefined) return await onRefresh(credential);
      // Slow enough that a second process racing would land inside the window.
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { accessToken: `at-${refreshes.length + 1}`, refreshToken: `rt-${refreshes.length + 1}`, expiresInSec: 3600 };
    },
  });
  return { store, own, desktop, refreshes };
}

test("two stores over one account spend the refresh token once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workbuddy-races-"));
  writeFileSync(
    join(dir, "own-auth.json"),
    JSON.stringify({ version: 1, credential: CN_CREDENTIAL }, null, 2),
  );
  const first = storeWith(dir);
  const second = storeWith(dir);

  // Both processes look at the same disk file at the same moment; without the
  // lock each one calls the rotating endpoint with `rt-1`.
  const [a, b] = await Promise.all([first.store.resolve(), second.store.resolve()]);
  assert.equal(first.refreshes.length + second.refreshes.length, 1, "the upstream was asked once");
  assert.equal(a.accessToken, b.accessToken, "the waiter adopts the winner's token");
  // Either store can win the lock, so the single spend is whichever one ran; the
  // loser adopts the written file and never reaches its own refresh.
  assert.equal([...first.refreshes, ...second.refreshes][0], "rt-1");
});

test("a refresh that lands while we wait is adopted, not repeated", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workbuddy-wait-"));
  writeFileSync(join(dir, "own-auth.json"), JSON.stringify({ version: 1, credential: CN_CREDENTIAL }, null, 2));
  const files = storeWith(dir, {
    onRefresh: () => {
      throw new Error("should not be called");
    },
  });
  // A competitor finishes first and writes the copy we will read under the lock.
  writeFileSync(
    join(dir, "own-auth.json"),
    JSON.stringify(
      { version: 1, credential: { ...CN_CREDENTIAL, accessToken: "at-winner", refreshToken: "rt-winner", expiresAtMs: Date.now() + 3600_000 } },
      null,
      2,
    ),
  );
  const credential = await files.store.resolve();
  assert.equal(credential.accessToken, "at-winner");
  assert.equal(files.refreshes.length, 0);
});

test("a refresh keeps the refresh window the file stated", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workbuddy-window-"));
  writeFileSync(join(dir, "own-auth.json"), JSON.stringify({ version: 1, credential: CN_CREDENTIAL }, null, 2));
  const files = storeWith(dir);

  await files.store.resolve();
  const stored = JSON.parse(readFileSync(files.own, "utf8")).credential;
  assert.equal(
    stored.refreshExpiresAtMs,
    CN_CREDENTIAL.refreshExpiresAtMs,
    "the refresh response never restates it, so the stored value has to survive",
  );
  const status = await files.store.status();
  assert.equal(status.refreshExpiresAtMs, CN_CREDENTIAL.refreshExpiresAtMs, "and status keeps reporting it");
});

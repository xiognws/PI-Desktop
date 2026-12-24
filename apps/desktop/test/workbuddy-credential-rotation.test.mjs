/**
 * A signed-in WorkBuddy app must be enough, whatever our own copy says.
 *
 * Customers who keep the WorkBuddy desktop client signed in were getting
 * `not_signed_in` from the gateway. The client refreshes on its own timer and
 * rotates the refresh token when it does, so the credential copy this plugin
 * keeps can be dead — expired access token, revoked refresh token — while the
 * user never signed out. Worse, the client does not always state `expiresAt`,
 * and an absent expiry was read as "expired".
 *
 * Three rules follow, and all are driven here against real files:
 *
 * - when our copy is due for a refresh, the app's own file is read first and
 *   adopted if it carries a different, unexpired token;
 * - a refresh that fails falls back to that file;
 * - only an expiry the file actually states may be reported as "signed out".
 *
 * The two failing shapes below were reproduced against the previous build:
 * both ended in "token refresh failed and the access token is expired" while
 * the desktop client held a working session.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const core = require("../resources/in-app-providers/workbuddy/core.cjs");

const VARIANT = core.WORKBUDDY_VARIANTS[0];
const MINUTE = 60_000;

/** A scratch auth directory holding whatever the test wants to exist. */
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "workbuddy-rotation-"));
  return {
    dir,
    own: join(dir, "own-auth.json"),
    desktop: join(dir, "workbuddy-desktop.info"),
    writeOwn(credential) {
      writeFileSync(this.own, JSON.stringify({ version: 1, credential }, null, 2));
    },
    writeDesktop({ accessToken, expiresInMs, refreshToken = "rt-desktop", uid = "u1" }) {
      mkdirSync(join(this.dir), { recursive: true });
      writeFileSync(
        this.desktop,
        JSON.stringify({
          auth: {
            accessToken,
            refreshToken,
            expiresAt: expiresInMs === undefined ? undefined : Date.now() + expiresInMs,
            domain: "codebuddy.cn",
          },
          account: { uid },
        }),
      );
    },
  };
}

/** A store over that directory, with a refresh endpoint that always refuses. */
function storeFor(files, { refresh, margin = 5 * MINUTE } = {}) {
  return new core.WorkBuddyCredentialStore({
    variant: VARIANT,
    ownPath: files.own,
    desktopPath: files.desktop,
    refreshMarginMs: margin,
    refresh:
      refresh ??
      (async () => {
        throw new Error("upstream refresh rejected: token rotated");
      }),
  });
}

test("the app's rotated session is adopted instead of spending a refresh", async () => {
  const files = scratch();
  files.writeOwn({ accessToken: "stale", refreshToken: "rt-stale", expiresAtMs: Date.now() - MINUTE, domain: "codebuddy.cn", uid: "u1" });
  files.writeDesktop({ accessToken: "fresh-from-app", expiresInMs: 30 * MINUTE });
  let refreshed = 0;
  const store = storeFor(files, { refresh: async () => { refreshed += 1; throw new Error("should not be called"); } });

  const credential = await store.resolve();
  assert.equal(credential.accessToken, "fresh-from-app");
  assert.equal(refreshed, 0, "the app's file answers the question for free");
});

test("a refused refresh falls back to the app's file", async () => {
  const files = scratch();
  // Nothing in the app's file yet, so the first resolve sees only our dead copy.
  files.writeOwn({ accessToken: "stale", refreshToken: "rt-rotated-away", expiresAtMs: Date.now() - MINUTE, domain: "codebuddy.cn", uid: "u1" });
  const store = storeFor(files, {
    refresh: async () => {
      // The client rotated its token while we were asking; it writes its file
      // and then our refresh is rejected.
      files.writeDesktop({ accessToken: "written-during-refresh", expiresInMs: 30 * MINUTE });
      throw new Error("upstream refresh rejected: token rotated");
    },
  });

  const credential = await store.resolve();
  assert.equal(credential.accessToken, "written-during-refresh");
});

test("an expiry the file actually states is still a signed-out error", async () => {
  const files = scratch();
  files.writeOwn({ accessToken: "stale", refreshToken: "rt-dead", expiresAtMs: Date.now() - MINUTE, domain: "codebuddy.cn", uid: "u1" });
  const store = storeFor(files);

  await assert.rejects(() => store.resolve(), /token refresh failed and the access token is expired/u);
});

test("the app's token with no stated expiry is used, not dismissed", async () => {
  // Reproduced on the previous build: the client held a working token, simply
  // without `expiresAt`, and the gateway answered `not_signed_in`.
  const files = scratch();
  files.writeOwn({ accessToken: "stale", refreshToken: "rt-stale", expiresAtMs: Date.now() - MINUTE, domain: "codebuddy.cn", uid: "u1" });
  files.writeDesktop({ accessToken: "app-token-without-expiry", expiresInMs: undefined });
  const store = storeFor(files);

  const credential = await store.resolve();
  assert.equal(credential.accessToken, "app-token-without-expiry");
});

test("an unstated expiry is not an expired token", async () => {
  // WorkBuddy does not always write `expiresAt`. Treating that absence as
  // "expired" is what told signed-in customers they were signed out.
  const files = scratch();
  files.writeOwn({ accessToken: "no-expiry", refreshToken: "", expiresAtMs: 0, domain: "codebuddy.cn", uid: "u1" });
  const store = storeFor(files);

  const credential = await store.resolve();
  assert.equal(credential.accessToken, "no-expiry", "the token is sent and the upstream decides");
});

test("no credential at all still says so, and names where it looked", async () => {
  const files = scratch();
  const store = storeFor(files);
  await assert.rejects(() => store.resolve(), /no signed-in WorkBuddy account found/u);
});

test("WorkBuddy 5.13+ auth in ~/.workbuddy/auth outranks the legacy CodeBuddyExtension copy", () => {
  // WorkBuddy 5.13 moved its desktop login state to ~/.workbuddy/auth and left
  // the CodeBuddyExtension file behind as a stale copy. Reading the old file
  // first made the gateway report a live session as dead.
  const variant = { ...VARIANT, env: "WORKBUDDY_TEST_UNSET_AUTH_FILE" };
  const store = new core.WorkBuddyCredentialStore({
    variant,
    refresh: async () => {
      throw new Error("refresh must not be called while reading candidates");
    },
  });

  const candidates = store.resolveDesktopCandidates();
  assert.equal(candidates[0], join(homedir(), ".workbuddy", "auth", "workbuddy-desktop.info"));
  assert.ok(candidates.length > 1, "legacy locations stay as fallbacks for older WorkBuddy builds");
  assert.equal(new Set(candidates).size, candidates.length, "candidates are deduplicated");
});

test("WorkBuddy AI keeps its own filename under the new auth directory", () => {
  const ai = core.WORKBUDDY_VARIANTS.find((variant) => variant.id === "workbuddy-ai");
  assert.ok(ai !== undefined);
  const store = new core.WorkBuddyCredentialStore({
    variant: { ...ai, env: "WORKBUDDY_TEST_UNSET_AI_AUTH_FILE" },
    refresh: async () => {
      throw new Error("refresh must not be called while reading candidates");
    },
  });

  assert.equal(store.resolveDesktopCandidates()[0], join(homedir(), ".workbuddy", "auth", ai.desktopFilename));
});

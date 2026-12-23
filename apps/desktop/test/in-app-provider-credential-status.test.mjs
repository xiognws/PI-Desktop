/**
 * What startup learned about the gateway's login reaches the status snapshot.
 *
 * The customer case these cover: the WorkBuddy desktop client is not installed, so
 * the bridge has no credential, so `/models` answers 401 and the list stays empty.
 * Before this, the only trace was a log line — settings showed a port and zero
 * models, and nothing said the machine was missing an install.
 */
import assert from "node:assert/strict";

import test from "node:test";

const { InAppProviders, modelDiscoveryRetryable } = await import(
  "../electron/main/providers/in-app-providers.ts"
);
const { IN_APP_PROVIDERS } = await import("../electron/main/providers/types.ts");

const WORKBUDDY = IN_APP_PROVIDERS[0];
const API_KEY = "k".repeat(48);

/**
 * A supervisor whose start reports `credential`, and whose model list is refused
 * with `refusal`. Everything else is the minimum needed to reach the model read.
 */
function harness({ credential, refusal = null, modelRetryDelayMs } = {}) {
  const logs = [];
  const live = new Set();
  let listCalls = 0;
  const fetchImpl = async (url) => {
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(String(url))?.[1] ?? 0);
    if (String(url).endsWith(WORKBUDDY.healthPath)) {
      if (!live.has(port)) throw new Error("ECONNREFUSED");
      return { ok: true, json: async () => ({ ok: true, service: "pi-workbuddy-connect" }) };
    }
    if (String(url).endsWith("/models")) listCalls += 1;
    if (refusal) return { ok: false, status: refusal.status, text: async () => refusal.body };
    return { ok: true, json: async () => ({ object: "list", data: [{ id: "m-1" }] }) };
  };
  const supervisor = new InAppProviders({
    callHost: async (method, params) => {
      if (method === "providers.list") return { providers: [] };
      if (method === "providers.create") return { provider: { id: "row-1" } };
      if (method === "providers.update") {
        return { provider: { id: params?.id ?? "row-1", models: params?.models ?? [] } };
      }
      return {};
    },
    startGateway: async ({ port }) => {
      live.add(port);
      return {
        port,
        handle: { stop: async () => live.delete(port), onExit: () => {} },
        ...(credential === undefined ? {} : { credential }),
      };
    },
    readSettings: async () => ({ inAppProvider: { workbuddy: { enabled: true } } }),
    readApiKey: async () => API_KEY,
    fetchImpl,
    log: (level, message, data) => logs.push({ level, message, data }),
    healthPollMs: 1,
    healthTimeoutMs: 200,
    coldStartSettleMs: 0,
    ...(modelRetryDelayMs === undefined ? {} : { modelRetryDelayMs }),
    sleep: async () => {},
  });
  return { supervisor, logs, listCalls: () => listCalls };
}

test("a start that found no desktop client says so in the status snapshot", async () => {
  const { supervisor } = harness({
    credential: { desktopApp: "missing", searched: "complete" },
  });
  await supervisor.start();
  const [status] = supervisor.status();
  // The card reads this to say "install it and sign in" instead of showing a port
  // and a zero.
  assert.deepEqual(status.credential, { desktopApp: "missing", searched: "complete" });
});

test("a start that found the client reports the path it would use", async () => {
  const path = "C:\\Users\\me\\AppData\\Local\\Programs\\WorkBuddy\\WorkBuddy.exe";
  const { supervisor } = harness({ credential: { desktopApp: "found", path } });
  await supervisor.start();
  assert.deepEqual(supervisor.status()[0].credential, { desktopApp: "found", path });
});

test("switching a provider off forgets the verdict with the gateway", async () => {
  const { supervisor } = harness({
    credential: { desktopApp: "missing", searched: "complete" },
  });
  await supervisor.start();
  await supervisor.setEnabled("workbuddy", false);
  // A stopped gateway has no credential story to tell, and a stale "missing" would
  // keep the card blaming an install the user may have just done.
  assert.equal(supervisor.status()[0].credential, undefined);
});

test("a refused model list records the gateway's own reason", async () => {
  const { supervisor, logs } = harness({
    credential: { desktopApp: "missing", searched: "complete" },
    refusal: {
      status: 401,
      body: JSON.stringify({ error: { type: "no_credential", message: "no saved login" } }),
    },
  });
  await supervisor.start();
  const line = logs.find((entry) => entry.message === "[in-app] workbuddy: no model list yet");
  assert.ok(line, "the empty list is still reported");
  assert.equal(line.data.reason, "the gateway answered 401");
  // A bare 401 cannot tell "our loopback key was refused" from "this machine has no
  // upstream credential"; the gateway's type can, and that is the whole point.
  assert.equal(line.data.detail, "no_credential: no saved login");
  assert.deepEqual(line.data.credential, { desktopApp: "missing", searched: "complete" });
});

test("a refusal with no JSON body still leaves the status, never a crash", async () => {
  const { supervisor, logs } = harness({
    refusal: { status: 502, body: "<html>bad gateway</html>" },
  });
  await supervisor.start();
  const line = logs.find((entry) => entry.message === "[in-app] workbuddy: no model list yet");
  assert.equal(line.data.detail, "<html>bad gateway</html>");
});

test("only a transient answer takes the fast retry ladder", () => {
  const answer = (extra) => ({ models: [], timedOut: false, ...extra });
  assert.equal(modelDiscoveryRetryable({ models: [], timedOut: true }), true, "a slow read is transient");
  assert.equal(modelDiscoveryRetryable(answer({})), true, "a transport error has no status");
  assert.equal(modelDiscoveryRetryable(answer({ status: 502 })), true);
  assert.equal(modelDiscoveryRetryable(answer({ status: 429 })), true);
  assert.equal(modelDiscoveryRetryable(answer({ status: 408 })), true);
  // A refusal is a standing answer: asking again in five seconds cannot change it.
  assert.equal(modelDiscoveryRetryable(answer({ status: 401 })), false);
  assert.equal(modelDiscoveryRetryable(answer({ status: 403 })), false);
  assert.equal(modelDiscoveryRetryable(answer({ status: 404 })), false);
});

test("a refused model list is asked once, not on the fast ladder", async () => {
  // The field case: the WorkBuddy client is not installed, the bridge answers 401
  // on every read, and the old ladder re-read it every minute forever — ~1,300
  // identical warn lines a day on one install.
  const { supervisor, logs, listCalls } = harness({
    credential: { desktopApp: "missing", searched: "complete" },
    refusal: {
      status: 401,
      body: JSON.stringify({ error: { type: "no_credential", message: "no saved login" } }),
    },
    // With the fast ladder in play the refusal would be re-read in ~1 ms.
    modelRetryDelayMs: 1,
  });
  await supervisor.start();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(listCalls(), 1, "the 401 waits on the slow beat instead of the ladder");
  const lines = logs.filter((entry) => entry.message === "[in-app] workbuddy: no model list yet");
  assert.equal(lines.length, 1, "the refusal is written once");
  await supervisor.stop();
});

test("a transient refusal is re-read, but written once per distinct answer", async () => {
  const { supervisor, logs, listCalls } = harness({
    refusal: { status: 502, body: "<html>bad gateway</html>" },
    modelRetryDelayMs: 1,
  });
  await supervisor.start();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(listCalls() >= 3, `the 502 is still retried (calls=${listCalls()})`);
  // One line for the start answer, one for the first re-read, then silence: the
  // ladder keeps asking but the log stops repeating itself.
  const lines = logs.filter((entry) => /model list/.test(String(entry.message)));
  assert.equal(lines.length, 2, JSON.stringify(lines.map((line) => line.message)));
  await supervisor.stop();
});

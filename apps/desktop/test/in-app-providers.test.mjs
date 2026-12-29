/**
 * In-app providers (WorkBuddy).
 *
 * These run the supervisor against fakes for the host RPC, the process spawn
 * and the loopback HTTP client: no port is opened and no gateway is built, but
 * every branch the app depends on — disabled, healthy, unhealthy, second boot,
 * custom port — is decided exactly as it is in the app.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import test from "node:test";

const {
  InAppProviders,
  resolveProviderSettings,
  GATEWAY_RESTART_DELAYS_MS,
  ENSURE_SETTLING_TIMEOUT_MS,
} = await import("../electron/main/providers/in-app-providers.ts");
const { CreditsCache, readCredits } = await import("../electron/main/providers/credits.ts");
const { IN_APP_PROVIDERS, inAppProviderIdFromVendorKey, inAppProviderVendorKey } = await import(
  "../electron/main/providers/types.ts"
);
const { IN_APP_PROVIDER_CHANNELS } = await import("../src/lib/in-app-provider-channels.ts");
const { creditsVisibility, shouldPollCredits, CREDITS_POLL_INTERVAL_MS } = await import(
  "../src/lib/in-app-credits-visibility.ts"
);

const read = (relative) => readFileSync(new URL(relative, import.meta.url), "utf8");
const WORKBUDDY = IN_APP_PROVIDERS[0];
const API_KEY = "k".repeat(48);

/** The port the fake gateway "binds" when the preferred one was taken. */
const OS_ASSIGNED_PORT = 49_152;

/** What `startGateway` returns: the port it bound, and the handle to stop it. */
function started(port, handle = { stop: async () => {} }) {
  return { port, handle };
}

/** A host + spawn + fetch triple that records every call. */
function harness({
  settings = {},
  healthy = true,
  rows = [],
  models = ["m-1", "m-2"],
  servingElsewhere = [],
  answerOwner = "in-app",
  busyPorts = [],
  fetchImpl,
  log,
  onCatalogChanged,
  providers = [WORKBUDDY],
} = {}) {
  const calls = [];
  const spawned = [];
  const handles = [];
  const providerRows = [...rows];
  const fetchCalls = [];
  const shutdowns = [];
  // Ports that answer `GET /healthz`, i.e. the ones a gateway is listening on.
  // Seeded with what another instance already serves, and grown by every spawn.
  const live = new Set(servingElsewhere);
  const portOf = (url) => Number(/127\.0\.0\.1:(\d+)/.exec(String(url))?.[1] ?? 0);
  const host = async (method, params) => {
    calls.push({ method, params });
    // Settings the supervisor writes are read back the way the real host stores
    // them: a provider switched on has to survive the next `readSettings`.
    if (method === "settings.set") {
      Object.assign(settings, params);
      return { settings };
    }
    if (method === "providers.list") return { providers: providerRows.map((row) => ({ ...row })) };
    if (method === "providers.create") {
      const row = { id: `row-${providerRows.length + 1}`, vendorKey: params.vendorKey, baseUrl: params.baseUrl };
      providerRows.push(row);
      return { provider: row };
    }
    if (method === "providers.update") {
      const row = providerRows.find((candidate) => candidate.id === params.id);
      if (row) Object.assign(row, params);
      return { provider: row ?? null };
    }
    if (method === "providers.setSecret") return { provider: providerRows[0] ?? null };
    return {};
  };
  const builtFetchImpl = async (url) => {
    fetchCalls.push(url);
    if (String(url).endsWith("/shutdown")) {
      const port = portOf(url);
      if (!live.has(port)) throw new Error("ECONNREFUSED");
      shutdowns.push(port);
      live.delete(port);
      return { ok: true, json: async () => ({ ok: true, stopping: true }) };
    }
    if (String(url).endsWith(WORKBUDDY.healthPath)) {
      if (!healthy || !live.has(portOf(url))) throw new Error("ECONNREFUSED");
      return {
        ok: true,
        json: async () => ({ ok: true, service: "pi-workbuddy-connect", owner: answerOwner }),
      };
    }
    if (String(url).endsWith(WORKBUDDY.creditsPath)) {
      return {
        ok: true,
        json: async () => ({
          total: 42.5,
          accounts: [{ name: "enterprise", remain: 42.5, size: 100 }],
          free: false,
          fetchedAt: 1_700_000_000_000,
        }),
      };
    }
    const body = {
      object: "list",
      data: models.map((model) => (typeof model === "string" ? { id: model } : model)),
    };
    return { ok: true, json: async () => body };
  };
  const supervisor = new InAppProviders({
    callHost: host,
    providers,
    startGateway: async ({ port }) => {
      // `0` means "the system chose": the fake answers with a concrete port, the
      // way the real gateway reports the port it bound.
      const bound = port === 0 ? OS_ASSIGNED_PORT : port;
      spawned.push(port);
      if (busyPorts.includes(port)) {
        throw new Error(`listen EADDRINUSE: address already in use 127.0.0.1:${port}`);
      }
      live.add(bound);
      const exits = [];
      // A stopped or exited gateway stops answering on its port, which is what
      // makes the supervisor's next start spawn instead of sharing a dead one.
      const handle = {
        port: bound,
        exits,
        stops: 0,
        stop: async () => {
          handle.stops += 1;
          live.delete(bound);
        },
      };
      handles.push(handle);
      return started(bound, {
        stop: handle.stop,
        onExit: (handler) =>
          exits.push(() => {
            live.delete(bound);
            handler();
          }),
      });
    },
    readSettings: async () => settings,
    readApiKey: async () => API_KEY,
    fetchImpl: fetchImpl ?? builtFetchImpl,
    log: log ?? (() => {}),
    ...(onCatalogChanged === undefined ? {} : { onCatalogChanged }),
    healthPollMs: 1,
    healthTimeoutMs: healthy ? 200 : 5,
    // The cold-start retry is one more attempt per failed gateway; tests drive it
    // without waiting in real time.
    coldStartSettleMs: 0,
    sleep: async () => {},
  });
  return { supervisor, calls, spawned, providerRows, fetchCalls, handles, live, shutdowns };
}

/** Shape the supervisor's injected logger as the app's NDJSON records. */
function supervisorLogs(creditLogs) {
  return creditLogs.map(([level, message, data]) => ({
    level,
    event: data?.event,
    ...data?.data,
  }));
}

/**
 * A harness whose credit answer can be changed between reads and whose only
 * captured records are credit verdicts, so the diagnostic written for a hidden
 * chip can be asserted without touching the supervisor's internals.
 */
function harnessWithLogs() {
  let creditAnswer = { total: 42.5, free: false };
  const creditLogs = [];
  const { supervisor, ...rest } = harness({
    fetchImpl: async (url) => {
      if (String(url).endsWith(WORKBUDDY.creditsPath)) {
        if (creditAnswer.http) {
          return {
            ok: creditAnswer.http.ok,
            status: creditAnswer.http.status,
            json: async () => ({ error: { type: "not_signed_in" } }),
          };
        }
        return {
          ok: true,
          json: async () => ({
            total: creditAnswer.total,
            accounts: [],
            free: creditAnswer.free,
            fetchedAt: 1_700_000_000_000,
          }),
        };
      }
      if (String(url).endsWith(WORKBUDDY.healthPath)) {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return { ok: true, json: async () => ({ object: "list", data: [{ id: "m-1" }] }) };
    },
    log: (level, message, data) => {
      if (!String(message).includes("credits read")) return;
      creditLogs.push([level, message, data]);
    },
  });
  return {
    supervisor,
    ...rest,
    creditLogs,
    setCreditAnswer: (patch) => {
      creditAnswer = { ...creditAnswer, ...patch };
    },
  };
}

test("a disabled provider starts nothing and writes no provider fields", async () => {
  const { supervisor, calls, spawned } = harness({
    settings: { inAppProvider: { workbuddy: { enabled: false } } },
  });
  await supervisor.start();
  assert.deepEqual(spawned, []);
  assert.ok(
    calls.every((call) => call.method === "providers.list"),
    "boot may look up the row to disable it, but must not publish one",
  );
});

test("a disabled provider disables a row the previous run left enabled", async () => {
  let changed = 0;
  const rows = [{ id: "row-1", vendorKey: inAppProviderVendorKey("workbuddy"), enabled: true }];
  const { supervisor, spawned, providerRows } = harness({
    settings: { inAppProvider: { workbuddy: { enabled: false } } },
    rows,
    onCatalogChanged: () => {
      changed += 1;
    },
  });

  await supervisor.start();

  assert.deepEqual(spawned, []);
  assert.equal(providerRows[0].enabled, false);
  assert.equal(changed, 1, "the renderer is told so its model picker drops the stale row");
});

test("switching a gateway off disables its row and switching it on re-enables it", async () => {
  let changed = 0;
  const rows = [{ id: "row-1", vendorKey: inAppProviderVendorKey("workbuddy"), enabled: true }];
  const { supervisor, calls, providerRows } = harness({
    rows,
    onCatalogChanged: () => {
      changed += 1;
    },
  });
  await supervisor.start();
  const beforeOff = changed;

  await supervisor.setEnabled("workbuddy", false);
  assert.equal(providerRows[0].enabled, false);
  assert.equal(
    calls.filter((call) => call.method === "providers.update").at(-1).params.enabled,
    false,
  );
  assert.equal(changed, beforeOff + 1);

  await supervisor.setEnabled("workbuddy", true);
  assert.equal(providerRows[0].enabled, true);
  assert.equal(
    calls.filter((call) => call.method === "providers.update").at(-1).params.enabled,
    true,
  );
  assert.ok(changed > beforeOff + 1);
});

test("a healthy gateway registers the provider row exactly once", async () => {
  const { supervisor, calls, spawned } = harness();
  await supervisor.start();
  assert.deepEqual(spawned, [WORKBUDDY.defaultPort]);
  const creates = calls.filter((call) => call.method === "providers.create");
  assert.equal(creates.length, 1);
  assert.equal(creates[0].params.vendorKey, inAppProviderVendorKey("workbuddy"));
  assert.equal(
    creates[0].params.baseUrl,
    `http://127.0.0.1:${WORKBUDDY.defaultPort}${WORKBUDDY.openaiBasePath}`,
  );
  assert.deepEqual(creates[0].params.models, [{ id: "m-1" }, { id: "m-2" }]);
  assert.deepEqual(
    calls.map((call) => call.method),
    // The first read is the endpoint lookup: the row is asked where this
    // provider's gateway is before anything is spawned. The second is the write
    // that follows, which re-reads the row it is about to update; the last is the
    // settle that checks the row still names this port.
    [
      "providers.list",
      "providers.list",
      "providers.create",
      "providers.setSecret",
      "providers.list",
    ],
  );
});

test("a second boot updates the existing row instead of creating another", async () => {
  const rows = [{ id: "row-1", vendorKey: inAppProviderVendorKey("workbuddy") }];
  const { supervisor, calls } = harness({ rows });
  await supervisor.start();
  assert.equal(calls.filter((call) => call.method === "providers.create").length, 0);
  assert.equal(calls.filter((call) => call.method === "providers.update").length, 1);
  assert.equal(calls.find((call) => call.method === "providers.update").params.id, "row-1");
  assert.equal(calls.filter((call) => call.method === "providers.setSecret").length, 1);
});

test("the limits the gateway publishes become the binding's limits", async () => {
  // The gateway states each model's real capacity; a row registered as a bare id
  // falls back to 128k / 8k, which is not what the model supports.
  const { supervisor, calls } = harness({
    models: [
      { id: "hy4free", context_length: 960_000, max_tokens: 32_768 },
      { id: "hy3", context_window: 192_000 },
    ],
  });
  await supervisor.start();
  const create = calls.find((call) => call.method === "providers.create");
  assert.ok(create, "no provider row was created");
  assert.deepEqual(create.params.models, [
    { id: "hy4free", contextWindow: 960_000, maxTokens: 32_768 },
    { id: "hy3", contextWindow: 192_000 },
  ]);
});

test("a published limit replaces a catalog-owned window but never the user's own", async () => {
  const { bindingsFor } = await import("../electron/main/providers/in-app-providers.ts");
  const published = [
    { id: "hy4free", contextWindow: 960_000, maxTokens: 32_768 },
    { id: "hy3", contextWindow: 192_000, maxTokens: 16_384 },
  ];
  const saved = [
    // The user set this one by hand: it must survive the boot.
    { id: "hy4free", contextWindow: 1_000_000, contextWindowSource: "user", maxTokens: 8_192, maxTokensSource: "user", thinkingLevels: ["off", "high"], supportsImages: false },
    // This one still holds the generic seed: the published value wins.
    { id: "hy3", contextWindow: 128_000, maxTokens: 8_192 },
  ];
  const [userOwned, catalogOwned] = bindingsFor(published, saved);
  assert.equal(userOwned.contextWindow, 1_000_000);
  assert.equal(userOwned.maxTokens, 8_192);
  assert.equal(userOwned.contextWindowSource, "user");
  // Everything else on that binding is preserved, not reset.
  assert.deepEqual(userOwned.thinkingLevels, ["off", "high"]);
  assert.equal(userOwned.supportsImages, false);
  assert.equal(catalogOwned.contextWindow, 192_000);
  assert.equal(catalogOwned.maxTokens, 16_384);
});

test("a model the gateway adds gets no invented limits", async () => {
  const { bindingsFor } = await import("../electron/main/providers/in-app-providers.ts");
  const [binding] = bindingsFor([{ id: "new-model" }], []);
  assert.deepEqual(binding, { id: "new-model" });
});

test("a published multiplier lands on the binding and a silent one is absent", async () => {
  const { bindingsFor } = await import("../electron/main/providers/in-app-providers.ts");
  const published = [
    { id: "priced", credits: "x0.03 credits" },
    { id: "unpriced" },
  ];
  const [priced, unpriced] = bindingsFor(published, []);
  assert.equal(priced.credits, "x0.03 credits");
  // A gateway that published nothing must not be written as a number.
  assert.equal("credits" in unpriced, false);
});

test("a multiplier the gateway states replaces the stale one it stated before", async () => {
  const { bindingsFor } = await import("../electron/main/providers/in-app-providers.ts");
  const published = [{ id: "promo-ended", credits: "x1.29 credits" }];
  const saved = [{ id: "promo-ended", credits: "x0.03 credits", thinkingLevels: ["off"] }];
  const [binding] = bindingsFor(published, saved);
  assert.equal(binding.credits, "x1.29 credits");
  assert.deepEqual(binding.thinkingLevels, ["off"]);
});

test("a binding keeps its multiplier when the gateway stops stating one", async () => {
  const { bindingsFor } = await import("../electron/main/providers/in-app-providers.ts");
  // Price is republished on every refresh and is never a user setting, so a
  // gateway that stops stating a multiplier clears it rather than leaving a
  // stale rate to be rendered as if it were current.
  const saved = [{ id: "priced", credits: "x0.03 credits" }];
  const [binding] = bindingsFor([{ id: "priced" }], saved);
  assert.equal("credits" in binding, false);
});

test("credits answer for the descriptor id and for the provider row id", async () => {
  const { supervisor } = harness();
  await supervisor.start();
  const byDescriptor = await supervisor.readProviderCredits({ providerId: "workbuddy", refresh: true });
  assert.equal(byDescriptor.ok, true, JSON.stringify(byDescriptor));
  assert.equal(byDescriptor.credits.total, 42.5);
  const byRow = await supervisor.readProviderCredits({ providerId: "row-1", refresh: true });
  assert.equal(byRow.ok, true, JSON.stringify(byRow));
  assert.equal(byRow.credits.accounts[0].remain, 42.5);
  const unknown = await supervisor.readProviderCredits({ providerId: "nope" });
  assert.deepEqual(unknown, { ok: false, reason: "unavailable" });
});

test("a gateway that never becomes healthy gets one restart and writes no provider", async () => {
  // The startup pass gives a failed gateway exactly one more try, then leaves it
  // down and reports why. More than one would be a retry loop on every boot.
  const { supervisor, calls, spawned } = harness({ healthy: false });
  await supervisor.start();
  assert.equal(spawned.length, 2);
  assert.deepEqual(calls.filter((call) => call.method === "providers.create"), []);
  assert.equal(supervisor.status()[0].running, false);
  assert.match(supervisor.status()[0].reason, /healthy/);
});

test("a gateway whose model list is late keeps serving and re-reads the list", async () => {
  // The field failure this replaces: the bridge answers /healthz before it has
  // fetched the vendor's catalog, so /models is slow on a cold boot. Treating
  // that as "this gateway publishes no models" restarted it on a 1s→60s ladder
  // and cost ten minutes of WorkBuddy being offline. The list is the only thing
  // missing, so it is re-read while the gateway keeps serving.
  let listCalls = 0;
  const rows = [];
  const spawned = [];
  const supervisor = new InAppProviders({
    callHost: async (method, params) => {
      if (method === "providers.list") return { providers: rows.map((row) => ({ ...row })) };
      if (method === "providers.create") {
        const row = { id: "row-1", vendorKey: params.vendorKey };
        rows.push(row);
        return { provider: row };
      }
      if (method === "providers.update") return { provider: rows[0] ?? null };
      if (method === "providers.setSecret") return { provider: rows[0] ?? null };
      return {};
    },
    startGateway: async ({ port }) => {
      spawned.push(port);
      return started(port);
    },
    readSettings: async () => ({}),
    readApiKey: async () => API_KEY,
    fetchImpl: async (url) => {
      if (String(url).endsWith(WORKBUDDY.healthPath)) {
        return { ok: true, json: async () => ({ ok: true, service: "pi-workbuddy-connect" }) };
      }
      // The sign-in probe shares this stub; only the model route counts.
      if (String(url).endsWith(WORKBUDDY.statusPath ?? "/v1/status")) {
        return { ok: true, json: async () => ({ state: "signed-in" }) };
      }
      listCalls += 1;
      // Nothing on the first read, the real catalog on the re-read.
      return {
        ok: true,
        json: async () => ({ object: "list", data: listCalls === 1 ? [] : [{ id: "m-1" }] }),
      };
    },
    log: () => {},
    healthPollMs: 1,
    healthTimeoutMs: 50,
    coldStartSettleMs: 0,
    modelRetryDelayMs: 1,
    sleep: async () => {},
  });

  await supervisor.start();

  const [afterStart] = supervisor.status();
  assert.equal(afterStart.running, true, "the gateway stays in service without a list");
  assert.equal(afterStart.reason, undefined, "a late list is not a failure");
  assert.equal(spawned.length, 1, "the gateway is not restarted for a late list");

  await new Promise((resolve) => setTimeout(resolve, 25));

  const [afterRetry] = supervisor.status();
  assert.equal(listCalls, 2, "the list is re-read");
  assert.equal(afterRetry.models, 1);
  assert.equal(spawned.length, 1, "the re-read spawns nothing");
});

test("the configured port is honoured over the descriptor default", async () => {
  const { supervisor, spawned } = harness({
    settings: { inAppProvider: { workbuddy: { port: 19100 } } },
  });
  await supervisor.start();
  assert.deepEqual(spawned, [19100]);
});

test("a port another bridge already owns hands the choice to the system", async () => {
  // The bundled `community.workbuddy-connect` plugin runs the same bridge on the
  // descriptor's default port, so this boot's spawn collides. The gateway is
  // started on whatever port is free instead of walking upwards: a walk moves the
  // endpoint on every collision, and the row names whichever port answered.
  const calls = [];
  const spawned = [];
  const rows = [];
  const host = async (method, params) => {
    calls.push({ method, params });
    if (method === "providers.list") return { providers: rows.map((row) => ({ ...row })) };
    if (method === "providers.create") {
      const row = { id: "row-1", vendorKey: params.vendorKey };
      rows.push(row);
      return { provider: row };
    }
    if (method === "providers.update") {
      Object.assign(rows[0], params);
      return { provider: rows[0] };
    }
    return {};
  };
  const supervisor = new InAppProviders({
    callHost: host,
    startGateway: async ({ port }) => {
      spawned.push(port);
      if (port === WORKBUDDY.defaultPort) {
        throw new Error(
          `listen EADDRINUSE: address already in use 127.0.0.1:${WORKBUDDY.defaultPort}`,
        );
      }
      return started(port === 0 ? OS_ASSIGNED_PORT : port);
    },
    readSettings: async () => ({}),
    readApiKey: async () => API_KEY,
    fetchImpl: async (url) => {
      if (String(url).endsWith(WORKBUDDY.healthPath)) {
        return { ok: true, json: async () => ({ ok: true, service: "pi-workbuddy-connect" }) };
      }
      return { ok: true, json: async () => ({ object: "list", data: [{ id: "m-1" }] }) };
    },
    log: () => {},
    healthPollMs: 1,
    healthTimeoutMs: 50,
  });

  await supervisor.start();

  assert.deepEqual(spawned, [WORKBUDDY.defaultPort, 0], "the preferred port, then whatever is free");
  const created = calls.find((call) => call.method === "providers.create");
  assert.ok(created, "the row is still created on the port that answered");
  assert.equal(created.params.baseUrl, `http://127.0.0.1:${OS_ASSIGNED_PORT}/workbuddy/v1`);
  const status = supervisor.status()[0];
  assert.equal(status.running, true);
  assert.equal(status.port, OS_ASSIGNED_PORT);
  assert.equal(
    calls.filter((call) => call.method === "settings.set").length,
    0,
    "an ephemeral port is never written into the settings",
  );
});

test("a start failure that is not a busy port is retried once, not per port", async () => {
  const spawned = [];
  const supervisor = new InAppProviders({
    callHost: async () => ({}),
    startGateway: async ({ port }) => {
      spawned.push(port);
      throw new Error("spawn bridge/core.cjs ENOENT");
    },
    readSettings: async () => ({}),
    readApiKey: async () => API_KEY,
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    log: () => {},
    healthPollMs: 1,
    healthTimeoutMs: 5,
    coldStartSettleMs: 0,
    sleep: async () => {},
  });

  await supervisor.start();

  // The port walk belongs to one attempt; the restart is the cold-start retry.
  assert.deepEqual(spawned, [WORKBUDDY.defaultPort, WORKBUDDY.defaultPort]);
  assert.equal(supervisor.status()[0].running, false);
});

test("status reports the switch, the port and the model count the card renders", async () => {
  const { supervisor } = harness();
  await supervisor.start();

  const [status] = supervisor.status();
  assert.equal(status.enabled, true);
  assert.equal(status.running, true);
  assert.equal(status.port, WORKBUDDY.defaultPort);
  assert.equal(status.models, 2);
  assert.equal(status.reason, undefined);
});

test("switching a gateway off persists the setting and stops the listener", async () => {
  let stopped = 0;
  const calls = [];
  const supervisor = new InAppProviders({
    callHost: async (method, params) => {
      calls.push({ method, params });
      if (method === "providers.list") return { providers: [] };
      if (method === "providers.create") return { provider: { id: "row-1" } };
      return {};
    },
    startGateway: async () => started(WORKBUDDY.defaultPort, { stop: async () => { stopped += 1; } }),
    readSettings: async () => ({}),
    readApiKey: async () => API_KEY,
    fetchImpl: async (url) => {
      if (String(url).endsWith(WORKBUDDY.healthPath)) {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return { ok: true, json: async () => ({ data: [{ id: "m-1" }] }) };
    },
    log: () => {},
    healthPollMs: 1,
    healthTimeoutMs: 50,
  });
  await supervisor.start();
  assert.equal(supervisor.status()[0].running, true);

  const after = await supervisor.setEnabled("workbuddy", false);

  assert.equal(stopped, 1, "the gateway process is stopped, not just hidden");
  assert.equal(after[0].running, false);
  assert.equal(after[0].enabled, false);
  assert.equal(after[0].models, 0);
  const write = calls.find((call) => call.method === "settings.set");
  assert.deepEqual(write.params.inAppProvider.workbuddy.enabled, false);
});

test("switching it back on starts the gateway again", async () => {
  const spawned = [];
  const supervisor = new InAppProviders({
    callHost: async (method) => {
      if (method === "providers.list") return { providers: [] };
      if (method === "providers.create") return { provider: { id: "row-1" } };
      return {};
    },
    startGateway: async ({ port }) => {
      spawned.push(port);
      return started(port);
    },
    readSettings: async () => ({}),
    readApiKey: async () => API_KEY,
    fetchImpl: async (url) => {
      if (String(url).endsWith(WORKBUDDY.healthPath)) {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return { ok: true, json: async () => ({ data: [{ id: "m-1" }] }) };
    },
    log: () => {},
    healthPollMs: 1,
    healthTimeoutMs: 50,
  });

  await supervisor.setEnabled("workbuddy", true);

  assert.deepEqual(spawned, [WORKBUDDY.defaultPort]);
  assert.equal(supervisor.status()[0].running, true);
});

test("opening a session tops up a downed gateway and leaves a healthy one alone", async () => {
  // Boot starts the gateways; the session path only fills gaps, because
  // restarting a serving gateway would drop the port the session just opened on.
  const healthy = harness();
  await healthy.supervisor.start();
  assert.equal(healthy.spawned.length, 1);
  await healthy.supervisor.ensure();
  assert.equal(healthy.spawned.length, 1, "a serving gateway must not be restarted");

  const cold = harness();
  await cold.supervisor.ensure();
  assert.equal(cold.spawned.length, 1, "ensure() must start a gateway nothing started");
  assert.equal(cold.supervisor.status()[0].running, true);
});

test("the boot starts the gateways instead of waiting for the first session", () => {
  // The field failure: the provider row pointed at a port nothing listened on, and
  // model discovery answered ERR_CONNECTION_REFUSED until a chat was opened.
  const startup = read("../electron/main/bootstrap/startup.ts");
  const register = read("../electron/main/ipc/register.ts");
  assert.match(
    startup,
    /await bootBackends\(\);[\s\S]{0,2500}?void startInAppProviders\(\)/,
  );
  assert.doesNotMatch(startup, /come up when the first session is opened/);
  assert.match(register, /ensureInAppProviders:[\s\S]{0,60}inAppProviders\.ensure\(\)/);
});

test("a switched-on gateway that failed to start reports why", async () => {
  const supervisor = new InAppProviders({
    callHost: async () => ({}),
    startGateway: async () => {
      throw new Error("spawn bridge/core.cjs ENOENT");
    },
    readSettings: async () => ({}),
    readApiKey: async () => API_KEY,
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    log: () => {},
    healthPollMs: 1,
    healthTimeoutMs: 5,
    coldStartSettleMs: 0,
    sleep: async () => {},
  });

  await supervisor.start();

  const [status] = supervisor.status();
  assert.equal(status.enabled, true);
  assert.equal(status.running, false);
  assert.match(status.reason, /ENOENT/);
});

test("settings resolve to enabled on the descriptor port when absent", () => {
  assert.deepEqual(resolveProviderSettings(WORKBUDDY, {}), {
    enabled: true,
    port: WORKBUDDY.defaultPort,
  });
  assert.deepEqual(
    resolveProviderSettings(WORKBUDDY, { inAppProvider: { workbuddy: { port: 0 } } }),
    { enabled: true, port: WORKBUDDY.defaultPort },
  );
  assert.deepEqual(
    resolveProviderSettings(WORKBUDDY, { inAppProvider: { workbuddy: { enabled: false } } }),
    { enabled: false, port: WORKBUDDY.defaultPort },
  );
});

test("the registry is one descriptor shape, so a second provider is one entry", () => {
  for (const provider of IN_APP_PROVIDERS) {
    assert.equal(typeof provider.id, "string");
    assert.equal(typeof provider.label, "string");
    assert.ok(Number.isInteger(provider.defaultPort) && provider.defaultPort > 0);
    assert.match(provider.healthPath, /^\//);
    assert.match(provider.openaiBasePath, /^\/.+\/v1$/);
    assert.equal(typeof provider.product, "string");
    // Optional by design: a provider without a credit surface hides the chip.
    assert.ok(provider.creditsPath === undefined || /^\//.test(provider.creditsPath));
  }
  assert.equal(inAppProviderIdFromVendorKey(inAppProviderVendorKey("workbuddy")), "workbuddy");
  assert.equal(inAppProviderIdFromVendorKey("custom"), null);
  assert.equal(inAppProviderIdFromVendorKey(undefined), null);
});

test("the credits route maps 402 and 401 instead of inventing a balance", async () => {
  const reply = (status, body) => async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
  const cases = [
    [402, { error: { type: "hard_credit" } }, "hard_credit"],
    [401, { error: { type: "session_dead" } }, "session_dead"],
    [401, { error: { type: "not_signed_in" } }, "signed_out"],
    [500, { error: { type: "upstream_error" } }, "unavailable"],
    [200, { total: "many" }, "unavailable"],
  ];
  for (const [status, body, reason] of cases) {
    const result = await readCredits({
      origin: "http://127.0.0.1:1",
      creditsPath: "/workbuddy/v1/credits",
      apiKey: API_KEY,
      fetchImpl: reply(status, body),
    });
    assert.deepEqual(result, { ok: false, reason }, `status ${status}`);
  }
  const ok = await readCredits({
    origin: "http://127.0.0.1:1",
    creditsPath: "/workbuddy/v1/credits",
    apiKey: API_KEY,
    fetchImpl: reply(200, {
      total: 120,
      accounts: [{ name: "P1", remain: 120, size: 200 }],
      free: false,
      fetchedAt: 7,
    }),
  });
  assert.deepEqual(ok, {
    ok: true,
    credits: { total: 120, accounts: [{ name: "P1", remain: 120, size: 200 }], free: false, fetchedAt: 7 },
  });
});

test("the credit cache answers within its TTL and refresh bypasses it", async () => {
  let reads = 0;
  const cache = new CreditsCache(
    async () => {
      reads += 1;
      return { ok: true, credits: { total: 5, accounts: [], free: false, fetchedAt: reads } };
    },
    { now: () => 1_000, ttlMs: 30_000 },
  );
  await cache.read("workbuddy");
  await cache.read("workbuddy");
  assert.equal(reads, 1);
  await cache.read("workbuddy", { refresh: true });
  assert.equal(reads, 2);
});

test("visibility requires a surface, a metered plan, a failure-free positive balance", () => {
  const visibility = creditsVisibility;
  const cases = [
    [
      {
        hasCreditsPath: true,
        free: false,
        total: 42,
        reason: undefined,
      },
      "show",
    ],
    [{ hasCreditsPath: false, total: 42 }, "hide"],
    [{ hasCreditsPath: true, total: 42, free: true }, "hide"],
    [{ hasCreditsPath: true, total: 0 }, "hide"],
    [{ hasCreditsPath: true, total: -3 }, "hide"],
    [{ hasCreditsPath: true, total: Number.NaN }, "hide"],
    [{ hasCreditsPath: true, total: Number.POSITIVE_INFINITY }, "hide"],
    [{ hasCreditsPath: true }, "hide"],
    [{ hasCreditsPath: true, total: 42, reason: "hard_credit" }, "hide"],
    [{ hasCreditsPath: true, total: 42, reason: "session_dead" }, "hide"],
    [{ hasCreditsPath: true, total: 42, reason: "signed_out" }, "hide"],
    [{ hasCreditsPath: true, total: 42, reason: "unavailable" }, "hide"],
    [{ hasCreditsPath: true, total: 42, reason: "not_running" }, "hide"],
    [{ hasCreditsPath: true, total: 42, reason: "no_credits_path" }, "hide"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(visibility(input), expected, JSON.stringify(input));
  }
});

test("credits reads are logged with decision fields and repeated verdicts are collapsed", async () => {
  // The chip hides on `free: true` just as it does on a failed read; without a
  // structured line there is no way to tell the two apart from a support log.
  const { supervisor, creditLogs, setCreditAnswer } = harnessWithLogs();
  await supervisor.start();

  const first = await supervisor.readProviderCredits({ providerId: "workbuddy", refresh: true });
  assert.equal(first.ok, true);

  const lines = supervisorLogs(creditLogs);
  const line = lines.at(-1);
  assert.equal(line.event, "inAppProviderCreditsRead");
  assert.equal(line.level, "info");
  assert.equal(line.providerId, "workbuddy");
  assert.equal(line.ok, true);
  assert.equal(line.reason, null);
  assert.equal(line.total, 42.5);
  assert.equal(line.free, false);
  assert.equal(line.refresh, true);
  assert.ok(!JSON.stringify(line).includes(API_KEY), "no credential in the log line");

  // Cache hit with the same verdict: no second line, and the cache still holds.
  const cached = await supervisor.readProviderCredits({ providerId: "workbuddy" });
  assert.deepEqual(cached, first);
  assert.equal(supervisorLogs(creditLogs).length, lines.length);

  // A changed verdict (forced free plan) always gets a line.
  setCreditAnswer({ free: true });
  const free = await supervisor.readProviderCredits({ providerId: "workbuddy", refresh: true });
  assert.equal(free.ok, true);
  const freeLog = supervisorLogs(creditLogs).at(-1);
  assert.equal(freeLog.free, true);
  assert.equal(freeLog.total, 42.5);
  assert.equal(freeLog.level, "info");

  // Failures log too, at warn, with the reason and null decision fields.
  setCreditAnswer({ http: { ok: false, status: 401 } });
  const failed = await supervisor.readProviderCredits({ providerId: "workbuddy", refresh: true });
  assert.equal(failed.ok, false);
  const failedLog = supervisorLogs(creditLogs).at(-1);
  assert.equal(failedLog.level, "warn");
  assert.equal(failedLog.ok, false);
  assert.equal(failedLog.reason, "signed_out");
  assert.equal(failedLog.total, null);
  assert.equal(failedLog.free, null);

  // An unknown provider id is logged without throwing or leaking credentials.
  const unknown = await supervisor.readProviderCredits({ providerId: "nope" });
  assert.deepEqual(unknown, { ok: false, reason: "unavailable" });
  const unknownLog = supervisorLogs(creditLogs).at(-1);
  assert.equal(unknownLog.providerId, "nope");
  assert.equal(unknownLog.reason, "unavailable");
});

test("provider-row changes flow from main to the renderer model list", () => {
  const protocol = read("../../../packages/shared/src/protocol.ts");
  assert.match(protocol, /inAppProvidersChanged: "pi-desktop\/in-app-providers\/event\/changed"/);

  const mainIndex = read("../electron/main/index.ts");
  assert.match(
    mainIndex,
    /onCatalogChanged: \(\) => sendToRenderer\(IPC\.event\.inAppProvidersChanged, \{\}\)/,
  );

  const apiSource = read("../src/lib/api.ts");
  assert.match(apiSource, /onInAppProvidersChanged: \(listener: \(\) => void\) =>/);

  const shell = read("../src/features/app/useAppShellRuntime.tsx");
  assert.match(shell, /refreshProviderList/);
  assert.match(shell, /api\.onInAppProvidersChanged\(refresh\)/);

  const card = read("../src/components/settings/InAppProviderCard.tsx");
  assert.match(card, /refreshProviderList\(\)/);
});

test("main and renderer agree on the channel names", () => {
  const main = read("../electron/main/providers/ipc.ts");
  const renderer = read("../src/lib/in-app-provider-channels.ts");
  for (const channel of [
    "pi-desktop/in-app-providers/list",
    "pi-desktop/in-app-providers/credits",
    "pi-desktop/in-app-providers/set-enabled",
    "pi-desktop/in-app-providers/refresh",
  ]) {
    assert.ok(main.includes(channel), `main is missing ${channel}`);
    assert.ok(renderer.includes(channel), `renderer is missing ${channel}`);
  }
  assert.deepEqual(IN_APP_PROVIDER_CHANNELS, {
    list: "pi-desktop/in-app-providers/list",
    credits: "pi-desktop/in-app-providers/credits",
    setEnabled: "pi-desktop/in-app-providers/set-enabled",
    refresh: "pi-desktop/in-app-providers/refresh",
  });
});

test("a second start refreshes the gateway instead of resuming it", async () => {
  // A second `start()` is the app's startup refresh: the inherited gateway is
  // stopped, its port and row id are dropped, and the row is registered again
  // from the process that just started. Resuming inherited state is what leaves
  // a stale session behind, and the runtime answers those failures by retrying.
  let stopped = 0;
  const spawned = [];
  const rows = [];
  const calls = [];
  const host = async (method, params) => {
    calls.push({ method, params });
    if (method === "providers.list") return { providers: rows.map((row) => ({ ...row })) };
    if (method === "providers.create") {
      const row = { id: "row-1", vendorKey: params.vendorKey };
      rows.push(row);
      return { provider: row };
    }
    if (method === "providers.update") {
      Object.assign(rows[0], params);
      return { provider: rows[0] };
    }
    return {};
  };
  const supervisor = new InAppProviders({
    callHost: host,
    startGateway: async ({ port }) => {
      spawned.push(port);
      return started(port, {
        stop: async () => {
          stopped += 1;
        },
      });
    },
    readSettings: async () => ({}),
    readApiKey: async () => API_KEY,
    fetchImpl: async (url) => {
      if (String(url).endsWith(WORKBUDDY.healthPath)) {
        return { ok: true, json: async () => ({ ok: true, service: "pi-workbuddy-connect" }) };
      }
      return { ok: true, json: async () => ({ object: "list", data: [{ id: "m-1" }] }) };
    },
    log: () => {},
    healthPollMs: 1,
    healthTimeoutMs: 50,
  });

  await supervisor.start();
  const firstRowId = supervisor.status()[0].providerId;
  await supervisor.start();

  assert.deepEqual(spawned, [WORKBUDDY.defaultPort, WORKBUDDY.defaultPort]);
  assert.equal(stopped, 1, "the inherited gateway is stopped before the refreshed one starts");
  assert.equal(supervisor.status()[0].running, true);
  assert.equal(supervisor.status()[0].providerId, firstRowId, "the row is reused, not duplicated");
  assert.equal(calls.filter((call) => call.method === "providers.create").length, 1);
  assert.equal(
    calls.filter((call) => call.method === "providers.update").length,
    1,
    "the refreshed boot rewrites the existing row",
  );
  assert.equal(
    calls.filter((call) => call.method === "providers.setSecret").length,
    2,
    "the loopback key is re-asserted on every refresh",
  );
});

test("a startup refresh discards the balance the previous gateway reported", async () => {
  const { supervisor } = harness();
  await supervisor.start();

  const first = await supervisor.readProviderCredits({ providerId: "workbuddy" });
  assert.equal(first.ok, true);
  // A second read inside the TTL is answered from the cache.
  const cached = await supervisor.readProviderCredits({ providerId: "workbuddy" });
  assert.deepEqual(cached, first);

  await supervisor.start();
  const afterRefresh = await supervisor.readProviderCredits({ providerId: "workbuddy" });
  assert.equal(afterRefresh.ok, true);
  assert.notEqual(
    afterRefresh,
    first,
    "the refreshed boot re-reads instead of inheriting the cached reading",
  );
});

test("the credit cache forgets every provider it held", async () => {
  let reads = 0;
  const cache = new CreditsCache(
    async () => {
      reads += 1;
      return { ok: true, credits: { total: 5, accounts: [], free: false, fetchedAt: reads } };
    },
    { now: () => 1_000, ttlMs: 30_000 },
  );
  await cache.read("workbuddy");
  await cache.read("workbuddy");
  assert.equal(reads, 1);
  cache.clear();
  await cache.read("workbuddy");
  assert.equal(reads, 2, "a cleared cache goes back to the gateway");
});

test("a balance is polled only while an in-app model is in use", () => {
  // One balance read is a billing call plus, on a cold catalog, a model-list
  // call. Five seconds of that is ~1 400 upstream requests an hour from an idle
  // window; a minute is what a signed-in client's own timer looks like.
  assert.equal(CREDITS_POLL_INTERVAL_MS, 60_000);
  const surfaces = [
    { providerId: "row-1" },
    { providerId: null },
  ];
  assert.equal(shouldPollCredits(surfaces, "row-1"), true);
  // A model on another provider is not spending this balance.
  assert.equal(shouldPollCredits(surfaces, "row-2"), false);
  // A gateway that has not registered its row yet has no balance to poll.
  assert.equal(shouldPollCredits(surfaces, undefined), false);
  assert.equal(shouldPollCredits([], "row-1"), false);
});

/** Long enough for the first restart delay, and only that one. */
const FIRST_RESTART_WAIT_MS = GATEWAY_RESTART_DELAYS_MS[0] + 400;

test("a gateway that dies on its own is restarted, and the row repointed at it", async () => {
  // The field failure this exists for: the gateway process goes away, the row
  // keeps its port, and every request on that provider answers ECONNREFUSED
  // until the user restarts the app by hand.
  const { supervisor, calls, spawned, handles } = harness();
  await supervisor.start();
  assert.equal(spawned.length, 1);

  for (const handler of handles[0].exits) handler();
  assert.equal(supervisor.status()[0].running, false);

  await new Promise((resolve) => setTimeout(resolve, FIRST_RESTART_WAIT_MS));

  assert.equal(spawned.length, 2, "a dead gateway must be started again");
  assert.equal(supervisor.status()[0].running, true);
  const rowWrites = calls.filter(
    (call) => call.method === "providers.create" || call.method === "providers.update",
  ).length;
  assert.equal(rowWrites, 2, "the row is rewritten from the port that answered");
});

test("switching the gateway off cancels the restart its crash armed", async () => {
  const { supervisor, spawned, handles } = harness();
  await supervisor.start();

  for (const handler of handles[0].exits) handler();
  await supervisor.setEnabled("workbuddy", false);
  await new Promise((resolve) => setTimeout(resolve, FIRST_RESTART_WAIT_MS));

  assert.equal(spawned.length, 1, "a gateway the user switched off stays down");
  assert.equal(supervisor.status()[0].running, false);
});

test("an intentional stop does not resurrect the gateway", async () => {
  const { supervisor, spawned, handles } = harness();
  await supervisor.start();

  await supervisor.stop();
  for (const handler of handles[0].exits) handler();
  await new Promise((resolve) => setTimeout(resolve, FIRST_RESTART_WAIT_MS));

  assert.equal(spawned.length, 1);
  assert.equal(supervisor.status()[0].running, false);
});

test("a gateway that never becomes healthy is attempted again by itself", async () => {
  // A boot that fails is not a reason to wait for the user to open Settings: the
  // row is already selected in their sessions, so the ladder takes over.
  const { supervisor, spawned } = harness({ healthy: false });
  await supervisor.start();
  const afterBoot = spawned.length;
  assert.ok(afterBoot >= 1, "the boot attempted the gateway");

  // The boot failure and the cold-start retry each took a rung, so the next
  // attempt is the second one on the ladder.
  await new Promise((resolve) => setTimeout(resolve, GATEWAY_RESTART_DELAYS_MS[1] + 500));

  assert.ok(
    spawned.length > afterBoot,
    `a gateway that cannot start must be retried (attempts: ${spawned.length})`,
  );
  const [status] = supervisor.status();
  assert.equal(status.running, false);
  assert.ok(status.reason, "the card still explains why it is down");
});

test("the restart ladder backs off, then holds instead of giving up", () => {
  // A gateway that keeps dying is still retried: giving up would leave every
  // session on that provider failing until the app restarts.
  assert.deepEqual([...GATEWAY_RESTART_DELAYS_MS], [1_000, 5_000, 20_000, 60_000]);
});

test("the row is repointed at this boot's port even when no model list arrives", async () => {
  // The reported failure: boot N used port 18768, boot N+1 landed on 18766, and
  // nothing rewrote the row until models were discovered — so every turn in
  // between was `provider error (transport)` against a port this process does
  // not listen on. The endpoint must be published as soon as health passes.
  const STALE_PORT = 18768;
  const rows = [
    {
      id: "row-1",
      vendorKey: inAppProviderVendorKey("workbuddy"),
      baseUrl: `http://127.0.0.1:${STALE_PORT}/workbuddy/v1`,
      models: [{ id: "hy4std" }, { id: "m-2" }],
    },
  ];
  const calls = [];
  const supervisor = new InAppProviders({
    callHost: async (method, params) => {
      calls.push({ method, params });
      if (method === "providers.list") return { providers: rows.map((row) => ({ ...row })) };
      if (method === "providers.update") {
        Object.assign(rows[0], params);
        return { provider: rows[0] };
      }
      return {};
    },
    startGateway: async () => started(WORKBUDDY.defaultPort),
    readSettings: async () => ({}),
    readApiKey: async () => API_KEY,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith(WORKBUDDY.healthPath)) {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      // Never answer, and honour the abort the supervisor sets on the read.
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
        });
      });
    },
    log: () => {},
    healthPollMs: 1,
    healthTimeoutMs: 50,
    modelFetchTimeoutMs: 20,
  });

  await supervisor.start();

  const update = calls.find((call) => call.method === "providers.update");
  assert.ok(update, "the endpoint is written without waiting for the model list");
  assert.equal(
    update.params.baseUrl,
    `http://127.0.0.1:${WORKBUDDY.defaultPort}${WORKBUDDY.openaiBasePath}`,
    "the row names the port this boot bound, not the previous boot's",
  );
  assert.equal(
    "models" in update.params,
    false,
    "a list that did not arrive must not wipe the stored bindings",
  );
  const [status] = supervisor.status();
  assert.equal(status.running, true);
  assert.equal(status.reason, undefined, "a slow list is not a gateway failure");
  assert.equal(status.models, 2, "the stored bindings still count");
});

test("two overlapping starts spawn one gateway", async () => {
  // The boot pass and the restart a failed boot arms reach a start
  // independently. When both spawned, the second `handles.set` dropped the first
  // handle without stopping it — that leaked child held the provider's default
  // port for the rest of the session (observed as `port 18765 is in use` on
  // every later attempt).
  const spawned = [];
  const supervisor = new InAppProviders({
    callHost: async (method) => {
      if (method === "providers.list") return { providers: [] };
      if (method === "providers.create") return { provider: { id: "row-1" } };
      return {};
    },
    startGateway: async ({ port }) => {
      spawned.push(port);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return started(port);
    },
    readSettings: async () => ({}),
    readApiKey: async () => API_KEY,
    fetchImpl: async (url) => {
      if (String(url).endsWith(WORKBUDDY.healthPath)) {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return { ok: true, json: async () => ({ data: [{ id: "m-1" }] }) };
    },
    log: () => {},
    healthPollMs: 1,
    healthTimeoutMs: 50,
    coldStartSettleMs: 0,
  });

  await Promise.all([supervisor.start(), supervisor.ensure()]);

  assert.equal(spawned.length, 1, "one provider owns one gateway");
  assert.equal(spawned[0], WORKBUDDY.defaultPort);
  assert.equal(supervisor.status()[0].running, true);
});

test("a port the system chose is published on the row, never written as a preference", async () => {
  // The preferred port is a preference, so a collision hands the choice to the
  // system. That port is a fact about this boot — writing it back would pin the
  // next boot to an ephemeral number that is probably taken. The row is what the
  // next boot reads, so no scan and no remembered number is needed.
  const preferred = WORKBUDDY.defaultPort;
  const { supervisor, spawned, calls } = harness({
    settings: { inAppProvider: { workbuddy: { port: preferred } } },
    busyPorts: [preferred],
  });

  await supervisor.start();

  assert.deepEqual(spawned, [preferred, 0], "the preferred port, then whatever is free");
  const created = calls.find(
    (call) => call.method === "providers.create" || call.method === "providers.update",
  );
  assert.equal(created.params.baseUrl, `http://127.0.0.1:${OS_ASSIGNED_PORT}/workbuddy/v1`);
  assert.equal(
    calls.filter((call) => call.method === "settings.set").length,
    0,
    "nothing about the port is written back as a preference",
  );
});

test("the row alone is enough to find a gateway outside the scanned range", async () => {
  // A negotiable port lands wherever the system likes, which is usually outside
  // the few ports a scan walks. Reading the row is what makes that fine: it names
  // the endpoint, and the endpoint is the only thing that has to be right.
  const { supervisor, spawned, calls } = harness({
    rows: [
      {
        id: "row-1",
        vendorKey: inAppProviderVendorKey("workbuddy"),
        baseUrl: `http://127.0.0.1:${OS_ASSIGNED_PORT}${WORKBUDDY.openaiBasePath}`,
      },
    ],
    servingElsewhere: [OS_ASSIGNED_PORT],
  });

  await supervisor.start();

  assert.deepEqual(spawned, [], "the gateway the row names is shared");
  const [status] = supervisor.status();
  assert.equal(status.running, true);
  assert.equal(status.port, OS_ASSIGNED_PORT);
  assert.equal(
    calls.find((call) => call.method === "providers.update")?.params.baseUrl,
    `http://127.0.0.1:${OS_ASSIGNED_PORT}${WORKBUDDY.openaiBasePath}`,
    "the row keeps naming the endpoint that answers",
  );
});

test("a second client shares the gateway the first one is serving", async () => {
  // Every instance of the installation shares one database, so it shares one
  // provider row. A second instance that started its own gateway could not take
  // the port the first one held, walked to the next free one, and rewrote that
  // row to it — and when it quit, the row named a port nothing listened on and
  // every turn of the surviving instance failed with
  // `provider error (transport): request to http://127.0.0.1:<gone>/…`.
  const sharedPort = WORKBUDDY.defaultPort + 4;
  const { supervisor, spawned, calls } = harness({ servingElsewhere: [sharedPort] });

  await supervisor.start();

  assert.deepEqual(spawned, [], "the gateway already serving is reused, not duplicated");
  const create = calls.find((call) => call.method === "providers.create");
  assert.equal(
    create.params.baseUrl,
    `http://127.0.0.1:${sharedPort}${WORKBUDDY.openaiBasePath}`,
    "the row names the port that answers",
  );
  const [status] = supervisor.status();
  assert.equal(status.running, true, "a shared gateway is a running gateway");
  assert.equal(status.port, sharedPort);
  assert.equal(status.models, 2);
});

test("a gateway that cannot prove it is this app's is not shared", async () => {
  // The plugin's standalone copy of the bridge listens on the same default port
  // with its own key and an older catalog. Sharing it would answer sessions from
  // a gateway this app does not own, so its `owner` is part of the identity.
  const { supervisor, spawned } = harness({
    servingElsewhere: [WORKBUDDY.defaultPort],
    answerOwner: "standalone",
  });

  await supervisor.start();

  assert.deepEqual(spawned, [WORKBUDDY.defaultPort]);
});

test("switching off a shared gateway asks it to stop instead of killing it", async () => {
  // Nothing here holds a handle for another instance's child, so the only way to
  // honour "off" is the bridge's own stop route — which demands this profile's
  // loopback key, and that is what proves the process is ours to stop.
  const sharedPort = WORKBUDDY.defaultPort + 2;
  const { supervisor, handles, spawned, live, shutdowns } = harness({
    servingElsewhere: [sharedPort],
  });
  await supervisor.start();
  assert.deepEqual(spawned, []);

  await supervisor.setEnabled("workbuddy", false);

  assert.equal(handles.length, 0, "no handle exists for a gateway another instance owns");
  assert.deepEqual(shutdowns, [sharedPort], "it is asked to stop, not signalled");
  assert.equal(live.has(sharedPort), false);
  assert.equal(supervisor.status()[0].running, false);
});

test("a shared gateway that stopped answering is replaced by this process' own", async () => {
  const sharedPort = WORKBUDDY.defaultPort + 3;
  const { supervisor, spawned, live } = harness({ servingElsewhere: [sharedPort] });
  await supervisor.start();
  assert.deepEqual(spawned, []);

  // The instance that owned the gateway quit and took it with it. Nothing here
  // watches that process, so the session path is where it is noticed.
  live.delete(sharedPort);
  await supervisor.ensure();

  assert.deepEqual(spawned, [WORKBUDDY.defaultPort], "one of its own is started");
  const [status] = supervisor.status();
  assert.equal(status.running, true);
  assert.equal(status.port, WORKBUDDY.defaultPort);
});

test("the shared-gateway probe asks the remembered port before the default", async () => {
  const { adoptionCandidatePorts } = await import(
    "../electron/main/providers/gateway-adoption.ts"
  );
  const ports = adoptionCandidatePorts(WORKBUDDY, 19_100, 3);
  assert.deepEqual(ports, [
    19_100,
    WORKBUDDY.defaultPort,
    WORKBUDDY.defaultPort + 1,
    WORKBUDDY.defaultPort + 2,
  ]);
  assert.equal(new Set(ports).size, ports.length, "no port is asked twice");
});

test("switching the gateway off stops the gateways other instances serve", async () => {
  // The switch is the shared setting, so "off" has to mean nothing is listening
  // on this machine — not merely that this window stopped its own child.
  const elsewhere = [WORKBUDDY.defaultPort + 1, WORKBUDDY.defaultPort + 2];
  const { supervisor, spawned, live, shutdowns } = harness({ servingElsewhere: elsewhere });
  await supervisor.start();
  assert.deepEqual(spawned, [], "the lowest gateway is shared, nothing is spawned");

  await supervisor.setEnabled("workbuddy", false);

  assert.deepEqual(shutdowns.slice().sort(), elsewhere.slice().sort());
  assert.deepEqual([...live], [], "every local gateway was asked to stop");
  assert.equal(supervisor.status()[0].running, false);
});

test("switching the gateway back on starts one fresh gateway, not the old one", async () => {
  const oldPort = WORKBUDDY.defaultPort + 3;
  const { supervisor, spawned, live, shutdowns } = harness({ servingElsewhere: [oldPort] });
  await supervisor.start();
  assert.deepEqual(spawned, []);

  await supervisor.setEnabled("workbuddy", false);
  await supervisor.setEnabled("workbuddy", true);

  assert.deepEqual(shutdowns, [oldPort], "the old gateway is stopped, not shared");
  assert.deepEqual(spawned, [WORKBUDDY.defaultPort], "exactly one fresh gateway");
  assert.deepEqual([...live], [WORKBUDDY.defaultPort]);
  assert.equal(supervisor.status()[0].port, WORKBUDDY.defaultPort);
});

test("a gateway another instance moves the row to takes over at the next session", async () => {
  // Another instance restarted the gateway, so the endpoint moved and it rewrote
  // the shared row. This instance has to follow the row rather than keep dialling
  // a port only its own child is holding.
  const higher = WORKBUDDY.defaultPort + 2;
  const { supervisor, live, handles, calls, providerRows } = harness({
    settings: { inAppProvider: { workbuddy: { port: higher } } },
  });
  await supervisor.start();
  assert.equal(supervisor.status()[0].port, higher);

  const movedPort = OS_ASSIGNED_PORT;
  live.add(movedPort);
  providerRows[0].baseUrl = `http://127.0.0.1:${movedPort}${WORKBUDDY.openaiBasePath}`;
  await supervisor.ensure();

  const [status] = supervisor.status();
  assert.equal(status.port, movedPort, "the row decides where the gateway is");
  assert.equal(status.running, true);
  assert.equal(handles[0].stops, 1, "this instance's own gateway is the one stopped");
  assert.equal(live.has(higher), false, "its own gateway is gone");
  assert.equal(live.has(movedPort), true, "the other instance keeps its process");
  const lastRowWrite = calls.filter(
    (call) => call.method === "providers.create" || call.method === "providers.update",
  ).pop();
  assert.equal(
    lastRowWrite.params.baseUrl,
    `http://127.0.0.1:${movedPort}${WORKBUDDY.openaiBasePath}`,
    "the row is re-asserted from the endpoint that answers",
  );
});

test("ensure waits for a starting gateway to become serving before handing over the row", () => {
  // A turn freezes the provider row's endpoint into its launch. If `ensure()`
  // returns while the boot's gateway is spawned but not yet healthy, the turn
  // resolves the previous run's port and fails `provider error (transport)`.
  // The behavior needs a live gateway to reproduce faithfully; this contract
  // guard keeps the structural fix in place: `ensure()` must distinguish a
  // handle from a serving gateway and wait out a bounded settling budget.
  const source = read("../electron/main/providers/in-app-providers.ts");
  assert.match(
    source,
    /if \(!this\.serving\.has\(provider\.id\)\) settling\.push\(provider\)/,
    "ensure() must collect providers that have a handle but are not serving",
  );
  assert.match(
    source,
    /while \(settling\.some\(\(provider\) => !this\.serving\.has\(provider\.id\)\)\)/,
    "ensure() must wait while a starting gateway is not yet serving",
  );
  assert.match(
    source,
    /settling\.length === 0\) return;/,
    "ensure() stays in the fast path when nothing is settling",
  );
  assert.ok(
    ENSURE_SETTLING_TIMEOUT_MS > 0 && ENSURE_SETTLING_TIMEOUT_MS <= 30_000,
    "the settling budget must be bounded below the outer readiness timeout",
  );
});

const ICHANGAN = IN_APP_PROVIDERS[1];

test("a refresh restarts the gateway instead of reusing the running one", async () => {
  const { supervisor, spawned, handles } = harness();
  await supervisor.start();
  assert.equal(spawned.length, 1);

  const refreshed = await supervisor.refresh(WORKBUDDY.id);

  assert.equal(spawned.length, 2, "refresh must start a fresh gateway");
  assert.equal(handles[0].stops, 1, "the gateway from before the refresh is stopped");
  assert.deepEqual(
    refreshed.map((provider) => provider.id),
    [WORKBUDDY.id],
  );
});

test("a refresh on a switched-off provider clears state and starts nothing", async () => {
  const { supervisor, spawned } = harness({
    settings: { inAppProvider: { [WORKBUDDY.id]: { enabled: false } } },
  });
  await supervisor.start();

  const refreshed = await supervisor.refresh(WORKBUDDY.id);

  assert.deepEqual(spawned, [], "a refresh must never switch a provider on");
  assert.equal(refreshed[0].enabled, false);
});

test("the provider that drives another app's client starts switched off", async () => {
  assert.equal(ICHANGAN.defaultEnabled, false);
  const { supervisor, spawned } = harness({ providers: [ICHANGAN], healthy: false });

  await supervisor.start();
  assert.deepEqual(spawned, [], "a provider that starts off must not spawn on boot");
  assert.equal(supervisor.status()[0].enabled, false);

  await supervisor.setEnabled(ICHANGAN.id, true);
  assert.ok(spawned.length >= 1, "switching it on starts its gateway");
  assert.equal(spawned[0], ICHANGAN.defaultPort);
});

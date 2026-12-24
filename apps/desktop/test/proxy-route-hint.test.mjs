import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  modelsFetchErrorText,
  proxyRouteHint,
} from "../src/components/settings/models-fetch-error-copy.ts";
import {
  PROXY_DECISION_TIMEOUT_MS,
  proxyRouteForFailure,
  resolveProxyDecision,
} from "../electron/main/proxy-decision.ts";

/**
 * A `t` that renders the key and its params instead of localized text: what is
 * under test is which copy this layer chooses and what it puts in front of the
 * user, not the translation itself (locale parity has its own check).
 */
const t = (key, params) =>
  params ? `${key} ${JSON.stringify(params)}` : key;

const ROUTE_KEY = "settings.probeWentThroughProxy";
const VIA_PROXY = { mode: "proxy", scheme: "proxy", server: "127.0.0.1:7897" };

describe("modelsFetchErrorText with the route it took", () => {
  it("names the proxy a network failure actually went through", () => {
    const text = modelsFetchErrorText(
      "net::ERR_CONNECTION_CLOSED",
      t,
      VIA_PROXY,
    );

    // The classification the user already relied on must survive untouched…
    assert.match(text, /^errors\.NETWORK_ERROR/);
    assert.match(text, /net::ERR_CONNECTION_CLOSED/);
    // …and the route that produced it is now visible.
    assert.match(text, new RegExp(`${ROUTE_KEY} .*127\\.0\\.0\\.1:7897`));
  });

  it("attaches to a timeout, the other branch with no answer", () => {
    const text = modelsFetchErrorText("This operation was aborted", t, VIA_PROXY);

    assert.match(text, /^errors\.TIMEOUT/);
    assert.ok(text.includes(ROUTE_KEY));
  });

  it("says nothing about proxies when the request went out directly", () => {
    const plain = modelsFetchErrorText("net::ERR_CONNECTION_CLOSED", t);
    assert.equal(plain, "errors.NETWORK_ERROR net::ERR_CONNECTION_CLOSED");
    assert.ok(!plain.includes(ROUTE_KEY));

    for (const route of [{ mode: "direct" }, { mode: "unknown" }]) {
      assert.ok(
        !modelsFetchErrorText("net::ERR_CONNECTION_CLOSED", t, route).includes(
          ROUTE_KEY,
        ),
        `${route.mode} must not mention a proxy`,
      );
    }
  });

  it("leaves a server that answered to explain itself", () => {
    // 401/404/429 prove a path existed, so the route is not the story.
    for (const raw of [
      "HTTP 401 Unauthorized",
      "Failed to fetch models (404): no route",
      "status: 429 too many requests",
      "not valid JSON in response body",
    ]) {
      const text = modelsFetchErrorText(raw, t, VIA_PROXY);
      assert.ok(!text.includes(ROUTE_KEY), `${raw} must not mention a proxy`);
    }
  });

  it("appends the route once, as a short trailing clause", () => {
    const text = modelsFetchErrorText("fetch failed", t, VIA_PROXY);

    assert.equal(text.split(ROUTE_KEY).length - 1, 1);
    assert.match(text, / · /);
    assert.ok(text.length < 200, "the route line must stay short");
  });
});

describe("proxyRouteHint", () => {
  it("uppercases the scheme so PROXY and SOCKS5 read alike", () => {
    assert.equal(
      proxyRouteHint({ mode: "proxy", scheme: "socks5", server: "127.0.0.1:1080" }, t),
      `${ROUTE_KEY} {"scheme":"SOCKS5","server":"127.0.0.1:1080"}`,
    );
    // A decision string without a scheme is still a proxy route.
    assert.match(
      proxyRouteHint({ mode: "proxy", server: "10.0.0.1:8080" }, t) ?? "",
      /"scheme":"PROXY"/,
    );
  });

  it("refuses to name a route it cannot state exactly", () => {
    assert.equal(proxyRouteHint(undefined, t), null);
    assert.equal(proxyRouteHint({ mode: "direct" }, t), null);
    assert.equal(proxyRouteHint({ mode: "unknown" }, t), null);
    assert.equal(proxyRouteHint({ mode: "proxy" }, t), null);
  });
});

describe("resolveProxyDecision", () => {
  it("asks for the exact URL that failed and reads the answer", async () => {
    const asked = [];
    const route = await resolveProxyDecision(
      "https://986986ai.cn/v1/models",
      async (url) => {
        asked.push(url);
        return "PROXY 127.0.0.1:7897";
      },
    );

    assert.deepEqual(route, {
      mode: "proxy",
      scheme: "proxy",
      server: "127.0.0.1:7897",
    });
    assert.deepEqual(asked, ["https://986986ai.cn/v1/models"]);
  });

  it("never rejects, because a hint is not worth a second failure", async () => {
    const throwing = await resolveProxyDecision(
      "https://x.test/v1",
      async () => {
        throw new Error("session is gone");
      },
    );
    assert.deepEqual(throwing, { mode: "unknown" });

    const hanging = await resolveProxyDecision(
      "https://x.test/v1",
      () => new Promise(() => {}),
      10,
    );
    assert.deepEqual(hanging, { mode: "unknown" });

    const emptyUrl = await resolveProxyDecision("", async () => {
      throw new Error("must never be asked");
    });
    assert.deepEqual(emptyUrl, { mode: "unknown" });
    assert.equal(PROXY_DECISION_TIMEOUT_MS, 500);
  });

  it("reports nothing unless the failure really used a proxy", async () => {
    assert.equal(
      await proxyRouteForFailure("https://x.test/v1", async () => "DIRECT"),
      undefined,
    );
    assert.equal(
      await proxyRouteForFailure("https://x.test/v1", async () => ""),
      undefined,
    );
    assert.deepEqual(
      await proxyRouteForFailure(
        "https://x.test/v1",
        async () => "SOCKS5 127.0.0.1:1080",
      ),
      { mode: "proxy", scheme: "socks5", server: "127.0.0.1:1080" },
    );
  });
});

/**
 * Classified copy for a failed live model-list probe.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { describeModelsFetchError } from "../src/components/settings/model-fetch-error.ts";

test("HTTP 401/403 become an unauthorized summary without the raw status line", () => {
  const view = describeModelsFetchError("model list request failed (401)");
  assert.equal(view.kind, "unauthorized");
  assert.equal(view.summaryKey, "errors.PROVIDER_UNAUTHORIZED");
  assert.equal(view.detail, undefined);
  assert.equal(describeModelsFetchError("HTTP 403 Forbidden").kind, "unauthorized");
});

test("HTTP 404 and 429 map to dedicated keys", () => {
  assert.deepEqual(describeModelsFetchError("model list request failed (404)"), {
    kind: "notFound",
    summaryKey: "settings.modelsFetchNotFound",
  });
  assert.deepEqual(describeModelsFetchError("HTTP 429"), {
    kind: "rateLimited",
    summaryKey: "errors.PROVIDER_RATE_LIMITED",
  });
});

test("timeouts, network failures, and HTML JSON dumps stay compact", () => {
  assert.equal(describeModelsFetchError("The operation was aborted.").kind, "timeout");
  assert.equal(describeModelsFetchError("Failed to fetch").kind, "network");
  assert.equal(describeModelsFetchError("fetch failed").kind, "network");
  const html = describeModelsFetchError(
    'Unexpected token \'<\', "<!DOCTYPE html>" is not valid JSON',
  );
  assert.equal(html.kind, "invalidResponse");
  assert.equal(html.detail, undefined);
  assert.equal(html.summaryKey, "settings.modelsFetchInvalidResponse");
});

test("other HTTP statuses keep the code; unknown errors keep a short detail", () => {
  const http = describeModelsFetchError("model list request failed (502)");
  assert.equal(http.kind, "http");
  assert.equal(http.summaryKey, "settings.modelsFetchFailedStatus");
  assert.deepEqual(http.summaryParams, { status: 502 });
  assert.equal(http.detail, undefined);

  const unknown = describeModelsFetchError("provider unavailable: upstream reset");
  assert.equal(unknown.kind, "unknown");
  assert.equal(unknown.summaryKey, "settings.modelsFetchFailed");
  assert.equal(unknown.detail, "provider unavailable: upstream reset");

  const dump = describeModelsFetchError(`<html>${"x".repeat(400)}</html>`);
  assert.equal(dump.kind, "unknown");
  assert.equal(dump.detail, undefined);

  assert.equal(describeModelsFetchError("").kind, "unknown");
  assert.equal(describeModelsFetchError().kind, "unknown");
});

test("Chromium net:: codes classify as the transport failure they are", () => {
  // The underscores defeat the `\b`-anchored names, so without an explicit rule
  // the real Electron failure lands in the generic copy and cannot be acted on.
  const closed = describeModelsFetchError("net::ERR_CONNECTION_CLOSED");
  assert.equal(closed.kind, "network");
  assert.equal(closed.summaryKey, "errors.NETWORK_ERROR");
  assert.equal(describeModelsFetchError("net::ERR_CONNECTION_RESET").kind, "network");
  assert.equal(describeModelsFetchError("net::ERR_NAME_NOT_RESOLVED").kind, "network");
  assert.equal(describeModelsFetchError("net::ERR_EMPTY_RESPONSE").kind, "network");
  assert.equal(describeModelsFetchError("net::ERR_TIMED_OUT").kind, "timeout");

  // A status in the message still wins: a server answered, this is not a route.
  assert.equal(
    describeModelsFetchError("Failed to fetch models (404) net::ERR_HTTP_RESPONSE_CODE_FAILURE").kind,
    "notFound",
  );
  // Plain prose that merely mentions an error code word is untouched.
  assert.equal(
    describeModelsFetchError("provider unavailable: upstream reset").kind,
    "unknown",
  );
});

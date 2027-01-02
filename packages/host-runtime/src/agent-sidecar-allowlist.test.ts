import { describe, expect, it } from "vitest";

import { HOST_PROXY_ALLOWED_METHODS } from "./agent-sidecar.js";

/**
 * The sidecar rejects any host method missing from HOST_PROXY_ALLOWED with
 * "host method not allowed from sidecar". host-core implemented the durable
 * memory RPCs, but the allowlist never listed them, so every memory read and
 * write failed silently while the agent prompt still advertised the tool.
 *
 * These methods are the contract the agent-runtime memory tool and the
 * per-turn recall injection depend on.
 */
const MEMORY_HOST_METHODS = [
  "memory.remember",
  "memory.recall",
  "memory.update",
  "memory.forget",
  "memory.mark_used",
] as const;

/**
 * Knowledge tools (ADR 0478) reach the host knowledge base through these
 * methods: `projects.list` maps the session's project path onto a project id,
 * and `knowledge.records.save` / `knowledge.records.search` are the in-session
 * write and read paths. host-core implements all three, so the allowlist has
 * to forward them as well — leaving the record methods out rejected every
 * in-session knowledge read and write with "host method not allowed from
 * sidecar" while the Knowledge page kept working through `knowledge-ipc`.
 */
const KNOWLEDGE_HOST_METHODS = [
  "projects.list",
  "knowledge.records.save",
  "knowledge.records.search",
] as const;

describe("sidecar host-method allowlist", () => {
  it.each(MEMORY_HOST_METHODS)("allows %s so durable memory works", (method) => {
    expect(HOST_PROXY_ALLOWED_METHODS.has(method)).toBe(true);
  });

  it.each(KNOWLEDGE_HOST_METHODS)("allows %s so knowledge tools work", (method) => {
    expect(HOST_PROXY_ALLOWED_METHODS.has(method)).toBe(true);
  });

  it("still rejects methods that were never allowlisted", () => {
    expect(HOST_PROXY_ALLOWED_METHODS.has("memory.notARealMethod")).toBe(false);
    expect(HOST_PROXY_ALLOWED_METHODS.has("fs.readAnything")).toBe(false);
  });
});

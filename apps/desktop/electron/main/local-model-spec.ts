/**
 * The `localModel` spec the kernel's router runs on.
 *
 * ADR 0417 puts a small bundled model behind the high-frequency, low-stakes
 * judgements. The kernel already owns everything that matters — the llama.cpp
 * FFI, the weights loader and the rule fallback — and reads the backend's paths
 * and limits out of a `localModel` object on the RPC params. Nothing in the
 * desktop sent one, so the backend stayed dormant and every decision took the
 * rule path.
 *
 * The spec is assembled here rather than in the kernel because only this process
 * knows where the installer put `resources/`. It stays a plain object: the kernel
 * validates it and falls back to its own defaults for anything missing, so a
 * wrong or stale path degrades to rules instead of failing a turn.
 */

/** Directories the kernel resolves its own bundle-relative defaults against. */
export type LocalModelSpec = {
  /**
   * Backend selector. `from_spec()` only creates the local inference provider
   * when `kind` or `apiStyle` is `local`; without it the router reports
   * PROVIDER_NOT_CONFIGURED (or silently uses a configured remote provider).
   */
  kind: "local";
  /** Absolute `<resources>` root; the kernel appends `models/…` and `llama/`. */
  resourcesRoot: string;
  /** Stable model id the router records in its decisions. */
  model: string;
};

/**
 * Weights and runtime DLLs live side by side under `resources/`, which is the
 * same tree `extraResources` in `apps/desktop/package.json` fills.
 *
 * `resourcesPath` is empty in a plain Node process (the E2E harness, a unit
 * test), so the spec is only produced when it points somewhere real: sending an
 * empty root would have the kernel look for weights relative to the CWD.
 */
export function localModelSpec(
  resourcesPath: string | undefined,
): LocalModelSpec | undefined {
  const root = resourcesPath?.trim();
  if (!root) return undefined;
  return { kind: "local", resourcesRoot: root, model: LOCAL_MODEL_ID };
}

/**
 * Id the kernel reports and the router logs. Must match
 * `DEFAULT_LOCAL_MODEL` in `crates/agent-core/src/provider/local_inference.rs`;
 * a mismatch does not break generation, it only makes the decision record name
 * a model that nothing answers to.
 */
export const LOCAL_MODEL_ID = "qwen3-1.7b";

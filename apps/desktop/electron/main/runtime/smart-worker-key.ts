/**
 * The pair's worker half as a delegation key.
 *
 * Smart mode's orchestrating turn is only allowed to plan and delegate: the
 * kernel withholds Bash, Read and Edit from it and refuses them with a pointer at
 * `Task`. That gate opens on two conditions — the turn was routed to `main`, and
 * `delegationDefaultModel` names a model the delegate can actually run on.
 *
 * The launch path already resolves delegation keys from the subagent catalog, and
 * the smart pair is offered to that loop. When the loop misses it — a provider row
 * that discovers its models at runtime instead of enumerating them, a row that was
 * only ever listed for its own turns — no default is sent, the gate stays shut, and
 * the orchestrator quietly does every step itself. The turn still looks "smart":
 * the pair is active, the tier is right, the model answers. It just never delegates.
 *
 * So the worker half is resolved on its own terms here, from the pair the user
 * already chose, and the reason for every refusal is named instead of guessed at.
 */

export type PairHalf = {
  providerId: string;
  modelId: string;
};

/** The fields of a provider row this decision reads. */
export type ProviderRowLike = {
  id: string;
  name?: string;
  vendorKey?: string;
  enabled?: boolean;
  authKind?: string;
  defaultModelId?: string | null;
  models?: ReadonlyArray<{ id: string }>;
};

export type WorkerKeyResult =
  | { key: string; reason: "already-a-key" | "registered" }
  | { key: undefined; reason: WorkerKeyRefusal };

export type WorkerKeyRefusal =
  | "no-provider-row"
  | "key-owned-by-another-row"
  | "provider-disabled"
  | "model-not-listed"
  | "no-secret"
  | "no-binding";

/**
 * Whether a provider row knows the model. Rows that discover their models at
 * runtime carry no static list, so an empty list is not a refusal. Routing and
 * the worker-key resolver both read this, so they never disagree about whether
 * the worker half is usable.
 */
export function providerRowListsModel(
  row: { defaultModelId?: string | null; models?: ReadonlyArray<{ id: string }> },
  modelId: string,
): boolean {
  if (row.defaultModelId === modelId) return true;
  const models = row.models ?? [];
  if (models.length === 0) return true;
  return models.some((model) => model.id === modelId);
}

export type WorkerKeyDeps<Row extends ProviderRowLike, Entry = Record<string, unknown>> = {
  rows: readonly Row[];
  /** The delegation catalog as it stands, keyed the way the kernel will name it. */
  known: Record<string, { id?: string; modelId?: string } | undefined>;
  /** Resolve a provider's stored credential; empty or a throw means unusable. */
  getSecret: (providerId: string) => Promise<string>;
  /**
   * Build the catalog entry for one model on one row. Only called once the row is
   * known to exist, to be enabled, and to have a usable credential.
   */
  buildBinding: (row: Row, modelId: string, apiKey: string) => Entry | Promise<Entry>;
};

export const OAUTH_AUTH_KIND = "oauth";

/** The key shape both the prompt and `Task.model` use for a model on a row. */
export function delegationKeyFor(row: ProviderRowLike, modelId: string): string {
  return `${row.vendorKey ?? row.name ?? row.id}/${modelId}`;
}

/**
 * Whether one catalog entry stands for this exact model on this exact row.
 *
 * `id` alone is not enough: two rows can serve the same model, and one row's
 * credential must never authorize the other's.
 */
export function bindingMatches(
  entry: { id?: string; modelId?: string } | undefined,
  row: ProviderRowLike,
  modelId: string,
): boolean {
  return entry?.id === row.id && entry?.modelId === modelId;
}

/**
 * Resolve the pair's worker half into a delegation key, or say why not.
 *
 * `register` is returned instead of applied so the caller owns the catalog it
 * mutates, and so this stays a decision with no side effects beyond the secret
 * lookup the caller injected.
 */
export async function ensureWorkerKey<Row extends ProviderRowLike, Entry = Record<string, unknown>>(
  half: PairHalf,
  deps: WorkerKeyDeps<Row, Entry>,
): Promise<
  | { ok: true; key: string; reason: "already-a-key" | "registered"; entry?: Entry }
  | { ok: false; reason: WorkerKeyRefusal }
> {
  const row = deps.rows.find((candidate) => candidate.id === half.providerId);
  if (!row) return { ok: false, reason: "no-provider-row" };

  const key = delegationKeyFor(row, half.modelId);
  const existing = deps.known[key];
  if (bindingMatches(existing, row, half.modelId)) {
    return { ok: true, key, reason: "already-a-key" };
  }
  // Another row holds this key. Replacing it would authorize a credential the
  // user never pointed at this model, so the pair goes without a default.
  if (existing?.id) return { ok: false, reason: "key-owned-by-another-row" };
  if (row.enabled === false) return { ok: false, reason: "provider-disabled" };
  if (!providerRowListsModel(row, half.modelId)) {
    return { ok: false, reason: "model-not-listed" };
  }

  const isVendorAccount = row.authKind === OAUTH_AUTH_KIND;
  let apiKey = "";
  if (!isVendorAccount && row.authKind !== "none") {
    try {
      apiKey = (await deps.getSecret(row.id)) ?? "";
    } catch {
      return { ok: false, reason: "no-secret" };
    }
    if (!apiKey) return { ok: false, reason: "no-secret" };
  }

  const entry = await deps.buildBinding(row, half.modelId, apiKey);
  if (!entry || Object.keys(entry).length === 0) return { ok: false, reason: "no-binding" };
  return { ok: true, key, reason: "registered", entry };
}

/**
 * Same-turn repeat guard.
 *
 * A model that re-issues an identical read-only call inside one request gets
 * nothing new: the earlier result is still in its own context. The duplicate
 * costs a full model round trip, a tool execution, and a second copy of the
 * output. Refusing the duplicate turns that waste into one short, actionable
 * tool result that names where the answer already is.
 *
 * Scope is deliberately narrow. Only side-effect-free knowledge tools are
 * guarded, and the record is dropped the moment any other tool runs, because a
 * write or a shell command can change what a file read returns. The guard never
 * looks across requests: a new request starts with an empty record.
 *
 * A call is recorded only once it finished (`confirm`), so a call a gate or a
 * permission check refused is never mistaken for a delivered result.
 *
 * This module owns no runtime state and performs no I/O.
 */

/** Tools whose repeated call with identical arguments cannot return new data. */
const GUARDED_TOOLS: ReadonlySet<string> = new Set(["Read", "Grep", "Glob"]);

const ENABLE_ENV = "PI_TURN_CALL_REPEAT_GUARD";
const MAX_ARGUMENT_CHARS = 2_000;
const MAX_TRACKED_CALLS = 256;

export interface GuardedToolCall {
  readonly id?: string;
  readonly name: string;
  readonly arguments?: unknown;
}

export interface RepeatRefusal {
  readonly block: true;
  readonly reason: string;
}

export function turnCallRepeatGuardEnabled(): boolean {
  const value = process.env[ENABLE_ENV];
  return value === undefined || !/^(0|false|off|no)$/i.test(value.trim());
}

/**
 * Tracks the read-only calls that already completed in the current request and
 * refuses an identical repeat.
 */
export class TurnCallRepeatGuard {
  private readonly seen = new Map<string, number>();
  private readonly refused = new Set<string>();
  private step = 0;

  /**
   * Starts a new request: nothing recorded for an earlier request survives, so
   * a call the model repeated after the user replied is served again.
   */
  reset(): void {
    this.seen.clear();
    this.refused.clear();
    this.step = 0;
  }

  /**
   * Reports whether `call` duplicates a completed call in this request.
   *
   * Returns `undefined` when the call should run normally.
   */
  refuse(call: GuardedToolCall): RepeatRefusal | undefined {
    // Any other tool may mutate what the tracked reads observed, so the record
    // no longer proves anything about them.
    if (!GUARDED_TOOLS.has(call.name)) {
      this.seen.clear();
      return undefined;
    }
    if (!turnCallRepeatGuardEnabled()) return undefined;
    const earlier = this.seen.get(callSignature(call));
    if (earlier === undefined) return undefined;
    if (call.id) this.refused.add(call.id);
    return { block: true, reason: repeatRefusalText(call.name, earlier) };
  }

  /** Records a call that completed, so an identical later call can be refused. */
  confirm(call: GuardedToolCall): void {
    if (!GUARDED_TOOLS.has(call.name)) return;
    // A call this guard refused never delivered a result to the model.
    if (call.id && this.refused.delete(call.id)) return;
    this.step += 1;
    const key = callSignature(call);
    if (this.seen.size >= MAX_TRACKED_CALLS && !this.seen.has(key)) {
      const oldest = this.seen.keys().next();
      if (!oldest.done) this.seen.delete(oldest.value);
    }
    this.seen.set(key, this.step);
  }
}

function repeatRefusalText(name: string, earlierStep: number): string {
  return (
    `Refused: you already called ${name} with these exact arguments at completed step ${earlierStep} of this request, ` +
    "and no write or shell command has run since, so the result is unchanged. " +
    "That result is still earlier in this conversation - use it instead of calling again. " +
    "Only repeat the call if the arguments change or a later tool changed the underlying data."
  );
}

function callSignature(call: GuardedToolCall): string {
  const args = stableStringify(call.arguments);
  const trimmed = args.length > MAX_ARGUMENT_CHARS ? `${args.slice(0, MAX_ARGUMENT_CHARS)}...` : args;
  return `${call.name}\u0000${trimmed}`;
}

/** Deterministic JSON so key order cannot fake a difference. */
function stableStringify(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

/**
 * Argument names models reach for instead of ours, mapped to the canonical
 * name. Every strong model has `file_path`/`query` burned in from pretraining
 * and sends them regardless of what the schema says, so the schema accepts both
 * spellings and `normalizeToolParams` folds the alias away before the host sees
 * the call (D273). Weaker models — issue #454 pinned longcat 2.0 — reach for
 * `filepath` / `filename` / `filePath` / `file` instead; folding those the same
 * way rescues the turn before the model gives up on the tool and silently falls
 * back to Bash.
 */
const PATH_ARG_ALIASES = {
  file_path: "path",
  filepath: "path",
  filePath: "path",
  filename: "path",
  fileName: "path",
  file: "path",
} as const;

export const TOOL_PARAM_ALIASES: Record<string, Record<string, string>> = {
  Read: { ...PATH_ARG_ALIASES },
  Write: { ...PATH_ARG_ALIASES },
  Edit: { ...PATH_ARG_ALIASES },
  BrowserPreview: { ...PATH_ARG_ALIASES },
  Glob: { query: "pattern" },
  Grep: { query: "pattern" },
};

/** Longest argument value quoted back in a diagnostic. */
const MAX_QUOTED_VALUE_CHARS = 200;

/** Argument names echoed back when a required one is missing. */
const MAX_SENT_KEYS_SHOWN = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidArgument(message: string): Error {
  return Object.assign(new Error(message), { errorCode: "INVALID_ARGUMENT" });
}

function quoted(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > MAX_QUOTED_VALUE_CHARS
    ? `${text.slice(0, MAX_QUOTED_VALUE_CHARS)}…`
    : text;
}

/**
 * Fails a call that names one argument under several spellings with different
 * values, e.g. `{"path": "src/a.tsx here?", "file_path": "src/a.tsx"}` (#2552).
 * Folding would have to pick one and silently drop the other, and either guess
 * can run the operation on a path the model did not mean; naming both values
 * lets the next call send exactly one. Identical values are one argument and
 * pass. Runs on the raw arguments, before `normalizeToolParams` drops aliases.
 */
export function rejectConflictingAliasedParams(toolName: string, params: unknown): void {
  const aliases = TOOL_PARAM_ALIASES[toolName];
  if (!aliases || !isRecord(params)) return;
  for (const canonical of new Set(Object.values(aliases))) {
    const spellings = [
      canonical,
      ...Object.keys(aliases).filter((alias) => aliases[alias] === canonical),
    ].filter((name) => params[name] !== undefined);
    const first = spellings[0];
    if (first === undefined) continue;
    const differing = spellings.filter((name) => !Object.is(params[name], params[first]));
    if (differing.length === 0) continue;
    const named = [first, ...differing]
      .map((name) => `\`${name}\` = ${quoted(params[name])}`)
      .join(", ");
    throw invalidArgument(
      `Invalid arguments for ${toolName}: ${named} name the same argument with different values. Send only \`${canonical}\`, with the exact intended value. Example: {"${canonical}": "..."}.`,
    );
  }
}

/**
 * Fails a call that named neither the canonical argument nor any accepted
 * alias spelling. Without this the now-optional canonical argument would reach
 * the host as `undefined` and surface as a confusing host-side error instead
 * of a schema one.
 *
 * The message echoes the keys the model actually sent. A weaker model that
 * omits `path` usually has it under some other spelling we did not anticipate,
 * and seeing its own payload lets it self-correct in one call instead of
 * retrying the same wrong shape for several rounds.
 */
export function requireAliasedParams(toolName: string, params: unknown): void {
  const aliases = TOOL_PARAM_ALIASES[toolName];
  if (!aliases || !isRecord(params)) return;
  for (const canonical of new Set(Object.values(aliases))) {
    if (params[canonical] !== undefined) continue;
    // A weaker model that keeps hitting this error gives up on the tool and
    // silently switches to Bash (issue #454). Naming the accepted spellings and
    // showing a minimal example lets the next call self-correct instead of the
    // whole turn falling back to shell.
    const acceptedAliases = Object.keys(aliases).filter(
      (alias) => aliases[alias] === canonical,
    );
    const aliasHint =
      acceptedAliases.length > 0
        ? ` (the alias${acceptedAliases.length > 1 ? "es" : ""} ${acceptedAliases
            .map((name) => `\`${name}\``)
            .join(", ")} ${acceptedAliases.length > 1 ? "are" : "is"} also accepted)`
        : "";
    const sent = sentParamsHint(params);
    throw invalidArgument(
      `Invalid arguments for ${toolName}: \`${canonical}\` is required${aliasHint}. ${sent}Example: {"${canonical}": "..."}.`,
    );
  }
}

/**
 * Every accepted spelling of every aliased argument, grouped by the canonical
 * name they fold onto: `{ path: ["path", "file_path", ...] }`.
 */
function spellingGroups(aliases: Record<string, string>): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const [alias, canonical] of Object.entries(aliases)) {
    const names = groups.get(canonical) ?? [canonical];
    names.push(alias);
    groups.set(canonical, names);
  }
  return groups;
}

/**
 * The advertised schema with one extra `anyOf` per aliased argument, requiring
 * at least one of its spellings.
 *
 * Aliased arguments are `Type.Optional` in the schema sent to the model so any
 * spelling validates (D273), which also lets a call that sent none of them
 * through. This schema exists only for validation inside the runtime and is
 * never sent to a provider, so the wire contract keeps accepting every
 * spelling while a call that sent no spelling at all is rejected.
 */
function strictAliasedParameters(
  parameters: unknown,
  groups: Map<string, string[]>,
): unknown {
  if (!isRecord(parameters)) return parameters;
  const branches = [...groups.values()].map((names) => ({
    anyOf: names.map((name) => ({ required: [name] })),
  }));
  // One aliased argument is the normal case, so keep the schema flat then.
  return branches.length === 1
    ? { ...parameters, anyOf: branches[0]!.anyOf }
    : { ...parameters, allOf: branches };
}

/** Names the accepted spellings, so a rejected call can resend one of them. */
function spellingsHint(groups: Map<string, string[]>): string {
  return [...groups]
    .map(
      ([canonical, names]) =>
        `\`${canonical}\` accepts any of ${names.map((name) => `\`${name}\``).join(", ")}.`,
    )
    .join(" ");
}

/**
 * The standard schema check for one tool, on the pi-agent-core `prepareArguments`
 * seam: the loop runs it before `beforeToolCall` and `execute`.
 *
 * The check runs against `strictAliasedParameters`, so a call that named
 * neither the canonical argument nor any accepted alias spelling fails here as
 * a schema error naming the missing argument and the arguments the model
 * actually sent — instead of reaching `execute` and surfacing as a bare
 * host-side rejection after the tool has started (D699).
 *
 * The thrown error is deliberate: pi-agent-core turns it into an error tool
 * result, so the model reads it and corrects the next call.
 */
export function prepareAliasedToolArguments<TTool extends { parameters: unknown }, TToolCall>(
  toolName: string,
  tool: TTool,
  validate: (tool: TTool, toolCall: TToolCall) => unknown,
): (args: unknown) => unknown {
  const aliases = TOOL_PARAM_ALIASES[toolName];
  // A tool without aliased arguments declares its own `required`, so the loop's
  // standard validation already covers it. Validating here too would only
  // duplicate that check.
  if (!aliases) return (args: unknown): unknown => args;
  const groups = spellingGroups(aliases);
  const strictTool: TTool = {
    ...tool,
    parameters: strictAliasedParameters(tool.parameters, groups),
  };
  return (args: unknown): unknown => {
    if (!isRecord(args)) return args;
    // pi-agent-core passes `{}` when the model's argument text was not a valid
    // JSON object, and its own validation reports that by quoting the raw text.
    // Rejecting the empty object here would replace that report with a bare
    // "missing argument"; the later `requireAliasedParams` still fails the
    // call when the model really did send nothing.
    if (Object.keys(args).length === 0) return args;
    const call = { type: "toolCall", id: "", name: toolName, arguments: args };
    try {
      return validate(strictTool, call as TToolCall);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // The schema reports the missing argument; the accepted spellings are the
      // part a weaker model needs to self-correct in one call (issue #454).
      throw invalidArgument(`${message}\n${spellingsHint(groups)}`);
    }
  };
}

/**
 * Names the keys the caller sent so a missing-argument error is actionable. The
 * model reads its own payload back and sees the mismatch ("I sent limit and
 * offset, not path"). Keys only, never values — a payload can be large and can
 * carry a secret the error would then leak into the transcript.
 */
function sentParamsHint(params: Record<string, unknown>): string {
  const keys = Object.keys(params);
  if (keys.length === 0) return "You sent no arguments. ";
  const listed = keys.slice(0, MAX_SENT_KEYS_SHOWN);
  const more = keys.length > listed.length ? ` and ${keys.length - listed.length} more` : "";
  return `You sent ${listed.map((name) => `\`${name}\``).join(", ")}${more}. `;
}

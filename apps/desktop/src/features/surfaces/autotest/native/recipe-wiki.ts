/**
 * The recipe book, read out of the engine's JSON.
 *
 * `docs/dev/llm-wiki-autotest-knowledge.md` §2.1 makes the page a projection of
 * the records, not a second body of content: the wiki view and the author step
 * are two renders of the same rows. This module is where the engine's payloads
 * become those rows, and it is the only place that decides what a row says.
 *
 * Three rules follow from §2.1, and they are the reason this file has no prose
 * in it at all:
 *
 * 1. every value a row shows is copied from a field (`name`, `text`, `span`,
 *    `params`, …). Nothing here assembles a fact — no composing a name out of
 *    two cells, no filling a missing value from a neighbour, no guessing a span
 *    label from three numbers when the engine already published `span`;
 * 2. a missing field is an empty string and the page shows an empty state,
 *    because a confident "0" or a plausible label would be a fabricated fact;
 * 3. `span` travels with the entry, so every entry the page shows can be cited.
 *
 * It is pure and React-free on purpose: a mapping that silently drops `text`
 * or rewrites a parameter list looks fine on screen, which is exactly the
 * failure this unit exists to prevent. Payloads arrive as `unknown` because the
 * page talks HTTP — a field this build does not know about must degrade to
 * "nothing to show" rather than throw inside a render.
 *
 * Copy is not decided here: every label is an i18n key, and the engine's own
 * vocabulary (`kind`, section names, `task_tag`) is compared literally and
 * never translated.
 */

/** The kinds the engine publishes, in the order the page lists them. */
export const CONTRACT_KINDS = [
  "callable",
  "did",
  "service",
  "message",
  "param",
  "model",
] as const;

/** One parameter, as the entry's JSON carries it. */
export type ParamField = {
  /**
   * The JSON key, verbatim (`name` is lifted to `ContractParam.name`). It stays
   * the engine's identifier instead of becoming a translated label: the point of
   * the list is to show the record, and a translated key would be prose about
   * the facts rather than the facts.
   */
  key: string;
  /** The value as text; objects and arrays arrive JSON-stringified, never summed up. */
  value: string;
};

export type ContractParam = { name: string; fields: ParamField[] };

/** One contract entry: a row of `kb_contract_entries`, exactly as published. */
export type ContractEntry = {
  id: string;
  /** Engine vocabulary (`callable` / `did` / …), compared literally. */
  kind: string;
  name: string;
  service: string;
  did: string;
  params: ContractParam[];
  /** Documented return shape(s), verbatim. */
  returns: string[];
  /** Documented error code(s), verbatim. */
  errors: string[];
  sourceDocId: string;
  charStart: number;
  charEnd: number;
  /** `<doc>:<start>-<end>` from the engine — the citation, never recomposed here. */
  span: string;
  /** The block the author prompt carries (`ContractEntry::render`), verbatim. */
  text: string;
  updatedAt: string;
};

/** What `GET …/recipe/contract` answered. */
export type ContractList = { entries: ContractEntry[]; total: number };

/** One `kind` bucket of the entry list. */
export type KindGroup = { kind: string; count: number; entries: ContractEntry[] };

/** One section of the assembled prompt. */
export type ContextSection = {
  /** `task` / `contract` / `exemplars` / `rules`, the engine's own names. */
  name: string;
  chars: number;
  items: number;
  /** Items the budget cost this section; the engine computes it. */
  dropped: number;
  truncated: boolean;
};

/** What `GET …/recipe/context` answered. */
export type AssembledContext = {
  taskTag: string;
  budget: number;
  chars: number;
  truncated: boolean;
  sections: ContextSection[];
  /** The prompt text itself — what the model will read. */
  prompt: string;
};

/** A verified script the author step is told to copy. */
export type Exemplar = {
  id: string;
  taskTag: string;
  title: string;
  script: string;
  chars: number;
  verifiedAt: string;
};

/** A human-written rules section. */
export type Rule = { section: string; bodyMd: string; chars: number };

/**
 * One script that cites the selected entry.
 *
 * `line` is the engine's own line number and `verifiedAt` is when a run of that
 * script last passed — empty when none has. The page prints each as given and never
 * recomputes one: a line number derived here from a byte offset would disagree with
 * the validator's `L<n>:` hints, and that disagreement is the fastest way to make a
 * citation worthless.
 */
export type CitedScript = { id: string; title: string; line: number; verifiedAt: string };

/** What `GET …/recipe/citations?entry_id=` answered. */
export type EntryCitations = {
  /** The entry the rows are about, as the engine identified it. */
  entryName: string;
  entryId: string;
  scripts: CitedScript[];
};

/* ------------------------------------------------------------------ parsing */

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/** A field's value as text without interpreting it: objects keep their JSON. */
function asValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null || value === undefined) return "";
  const json = JSON.stringify(value);
  return typeof json === "string" ? json : "";
}

function asCount(value: unknown): number {
  const number = typeof value === "number" ? value : Number(asText(value));
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : 0;
}

/**
 * The engine wraps its answers in `{ok, summary, data}`; a caller that already
 * unwrapped them (a test, a future route) is read as-is.
 */
function unwrap(payload: unknown): Record<string, unknown> {
  const body = asRecord(payload);
  const data = asRecord(body.data);
  return Object.keys(data).length > 0 ? data : body;
}

/**
 * One parameter object → name plus every other key, in the engine's order.
 *
 * Keys are kept rather than flattened into "type; range; description": the
 * entry's own JSON is the fact, and a flattened line would be this file writing
 * a sentence about it.
 */
export function parseParam(item: unknown): ContractParam {
  const record = asRecord(item);
  const fields: ParamField[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (key === "name") continue;
    const text = asValue(value);
    if (!text) continue;
    fields.push({ key, value: text });
  }
  return { name: asValue(record.name), fields };
}

/** One entry of `data.entries`. */
export function parseEntry(item: unknown): ContractEntry {
  const entry = asRecord(item);
  return {
    id: asText(entry.id),
    kind: asText(entry.kind),
    name: asText(entry.name),
    service: asText(entry.service),
    did: asText(entry.did),
    params: asArray(entry.params).map(parseParam),
    returns: asArray(entry.returns).map(asValue).filter((value) => value.length > 0),
    errors: asArray(entry.errors).map(asValue).filter((value) => value.length > 0),
    sourceDocId: asText(entry.source_doc_id),
    charStart: asCount(entry.char_start),
    charEnd: asCount(entry.char_end),
    span: asText(entry.span),
    text: typeof entry.text === "string" ? entry.text : "",
    updatedAt: asText(entry.updated_at),
  };
}

/**
 * `{ok, summary, data: {entries: [...], total, by_kind}}`.
 *
 * `total` is the engine's count, because it is the only number that describes
 * the answer rather than the page; the groups below are counted from the rows
 * themselves, so a header and its list cannot disagree.
 */
export function parseContractList(payload: unknown): ContractList {
  const data = unwrap(payload);
  const entries = asArray(data.entries)
    .map(parseEntry)
    .filter((entry) => entry.name.length > 0 || entry.id.length > 0);
  const declared = asCount(data.total);
  return { entries, total: declared > 0 ? declared : entries.length };
}

/**
 * The entry list as `kind` buckets, in the engine's kind order.
 *
 * A kind this build has never heard of is not dropped: it lands after the known
 * ones in the order it appeared, because the engine adding a kind must show up
 * on the page instead of vanishing from it.
 */
export function groupByKind(entries: ContractEntry[]): KindGroup[] {
  const groups: KindGroup[] = [];
  const index = new Map<string, number>();
  const bucket = (kind: string): KindGroup => {
    const existing = index.get(kind);
    if (existing !== undefined) return groups[existing];
    const group: KindGroup = { kind, count: 0, entries: [] };
    index.set(kind, groups.length);
    groups.push(group);
    return group;
  };
  for (const kind of CONTRACT_KINDS) bucket(kind);
  for (const entry of entries) {
    const group = bucket(entry.kind);
    group.entries.push(entry);
    group.count += 1;
  }
  return groups.filter((group) => group.count > 0);
}

/** One section of `data.sections`. */
export function parseContextSection(item: unknown): ContextSection {
  const section = asRecord(item);
  return {
    name: asText(section.name),
    chars: asCount(section.chars),
    items: asCount(section.items),
    dropped: asCount(section.dropped),
    truncated: section.truncated === true,
  };
}

/**
 * `{ok, summary, data: {task_tag, budget_chars, chars, truncated, sections, prompt}}`.
 *
 * `task_tag` is the engine's canonical choice, not the one the page asked for:
 * an unknown tag is folded into the fallback once, in Rust, and showing what it
 * folded to is the difference between reporting and guessing. `null` means the
 * answer carried nothing usable — not "empty", which is a legitimate prompt.
 */
export function parseContext(payload: unknown): AssembledContext | null {
  const data = unwrap(payload);
  const hasBody =
    Array.isArray(data.sections) || typeof data.prompt === "string" || asText(data.task_tag) !== "";
  if (!hasBody) return null;
  return {
    taskTag: asText(data.task_tag),
    budget: asCount(data.budget_chars),
    chars: asCount(data.chars),
    truncated: data.truncated === true,
    sections: asArray(data.sections).map(parseContextSection).filter((s) => s.name.length > 0),
    prompt: typeof data.prompt === "string" ? data.prompt : "",
  };
}

/**
 * What a `truncated` answer cost, stated as numbers the page can print.
 *
 * The per-section `dropped` is the only thing that says *which* layer paid: a
 * context can be truncated while the contract kept every entry, and a page that
 * only echoed the flag would be telling the user to look for a loss it cannot
 * point at.
 */
export function contextTruncation(context: AssembledContext): {
  truncated: boolean;
  droppedItems: number;
  droppedSections: string[];
} {
  const droppedSections = context.sections
    .filter((section) => section.truncated)
    .map((section) => section.name);
  const droppedItems = context.sections.reduce((sum, section) => sum + section.dropped, 0);
  return { truncated: context.truncated, droppedItems, droppedSections };
}

/** `{ok, summary, data: {exemplars: [...], total, task_tag}}`. */
export function parseExemplars(payload: unknown): Exemplar[] {
  const data = unwrap(payload);
  return asArray(data.exemplars)
    .map((item) => {
      const exemplar = asRecord(item);
      const script = typeof exemplar.script === "string" ? exemplar.script : "";
      return {
        id: asText(exemplar.id),
        taskTag: asText(exemplar.task_tag),
        title: asText(exemplar.title),
        script,
        chars: asCount(exemplar.chars) || script.length,
        verifiedAt: asText(exemplar.verified_at),
      };
    })
    .filter((exemplar) => exemplar.id.length > 0 || exemplar.script.length > 0);
}

/** `{ok, summary, data: {rules: [...], total, chars}}`. */
export function parseRules(payload: unknown): Rule[] {
  const data = unwrap(payload);
  return asArray(data.rules)
    .map((item) => {
      const rule = asRecord(item);
      const bodyMd = typeof rule.body_md === "string" ? rule.body_md : "";
      return {
        section: asText(rule.section),
        bodyMd,
        chars: asCount(rule.chars) || bodyMd.length,
      };
    })
    .filter((rule) => rule.section.length > 0);
}

/**
 * `{ok, summary, data: {entry, entry_id, scripts: [{id, title, line, verified_at}], total}}`.
 *
 * One row per `(script, line)` — the engine's unit, not a script's — because a
 * script that names an entry on three lines cites it three times and collapsing
 * them would hide which line to open. `entryName` comes from the engine's own
 * `entry` object; when it is missing the page shows the rows it did get against an
 * empty title rather than inventing one from the id.
 */
export function parseCitations(payload: unknown): EntryCitations {
  const data = unwrap(payload);
  const entry = asRecord(data.entry);
  const scripts = asArray(data.scripts)
    .map((item) => {
      const script = asRecord(item);
      return {
        id: asText(script.id),
        title: asText(script.title),
        line: asCount(script.line),
        verifiedAt: asText(script.verified_at),
      };
    })
    // A row with neither an id nor a title cannot be opened; keeping it would put a
    // blank line under "scripts citing this entry".
    .filter((script) => script.id.length > 0 || script.title.length > 0);
  return {
    entryName: asText(entry.name),
    entryId: asText(data.entry_id),
    scripts,
  };
}

/**
 * The tags this project actually has exemplars under.
 *
 * There is no tag-catalogue route, so the selector offers the tags the records
 * prove exist rather than a list this page would have to hard-code. An empty
 * list is a real answer: the project has no exemplar yet, and the page says so
 * instead of proposing tags nothing is filed under.
 */
export function taskTagOptions(exemplars: Exemplar[]): string[] {
  const seen = new Set<string>();
  for (const exemplar of exemplars) {
    if (exemplar.taskTag) seen.add(exemplar.taskTag);
  }
  return [...seen].sort();
}

/** The exemplars filed under one tag, in the engine's order. */
export function exemplarsForTag(exemplars: Exemplar[], tag: string): Exemplar[] {
  if (!tag) return exemplars;
  return exemplars.filter((exemplar) => exemplar.taskTag === tag);
}

/** `autotest.wiki.kind.<kind>`, with the engine's own word when unknown. */
export function kindLabelKey(kind: string): string {
  return (CONTRACT_KINDS as readonly string[]).includes(kind)
    ? `autotest.wiki.kind.${kind}`
    : kind;
}

const SECTION_LABEL_KEYS: Record<string, string> = {
  task: "autotest.wiki.preview.section.task",
  contract: "autotest.wiki.preview.section.contract",
  exemplars: "autotest.wiki.preview.section.exemplars",
  rules: "autotest.wiki.preview.section.rules",
};

/** `autotest.wiki.preview.section.<name>`, or the engine's name when unknown. */
export function sectionLabelKey(name: string): string {
  return SECTION_LABEL_KEYS[name] ?? name;
}

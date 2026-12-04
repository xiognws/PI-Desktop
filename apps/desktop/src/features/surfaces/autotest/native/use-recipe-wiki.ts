/**
 * The recipe book's data, read from the loopback engine through main.
 *
 * The engine is a local HTTP service the main process supervises, but the
 * renderer is not on its origin and the service sends no CORS headers, so a
 * direct `fetch` from here fails with "Failed to fetch" — measured, not assumed.
 * `api.autotestWorkbenchFetch` asks main for the path and returns the body, which
 * is the same seam `usePipelineOverview` uses; there is no second way to reach
 * these bytes.
 *
 * Four reads, all of them `GET`:
 *
 * - `/recipe/contract` — the entries, searched with `q` on the engine's side.
 *   Filtering here would be a second answer to "does this entry match", and the
 *   route already owns that question.
 * - `/recipe/exemplars` — every exemplar, so the tag selector offers the tags the
 *   records prove exist instead of a list typed into the page.
 * - `/recipe/rules` — the rules page, one section per row.
 * - `/recipe/context` — assembled on demand: it is the only read that answers
 *   "what will the model actually receive", and it is a question the user asks,
 *   not one the page should ask on every mount.
 * - `/recipe/citations?entry_id=` — the scripts that name the selected entry, in
 *   its own effect because the question changes when the selection does, not when
 *   the entry list reloads.
 *
 * Three states and none of them silent: `loading` until the first answer,
 * `ready` with whatever arrived, `failed` when the entries could not be read at
 * all. A partial answer stays `ready` with `errors` beside it — a missing rules
 * page is worth showing next to the entries that arrived, and a failed read must
 * be visible and retryable rather than rendering as an empty book.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../../../lib/api";
import {
  type AssembledContext,
  type CitedScript,
  type ContractEntry,
  type Exemplar,
  parseCitations,
  parseContext,
  parseContractList,
  parseExemplars,
  parseRules,
  type Rule,
  taskTagOptions,
} from "./recipe-wiki";

/** How long the search field settles before the engine is asked again. */
const SEARCH_DEBOUNCE_MS = 250;

/** `/api/projects/{id}` on the running service. */
function projectBase(port: number, projectId: string): string {
  return `http://127.0.0.1:${port}/api/projects/${encodeURIComponent(projectId)}`;
}

/** The engine's own message when it answered with an error body. */
function detailOf(body: unknown, status: number): string {
  if (body && typeof body === "object") {
    const detail = (body as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail) return detail;
  }
  return `HTTP ${status}`;
}

async function readJson(url: string): Promise<unknown> {
  // The page is not on the service's origin and the service sends no CORS
  // headers, so the renderer cannot fetch it directly. Main asks on our behalf,
  // which is also the only place that knows the live port.
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  const { status, body } = await api.autotestWorkbenchFetch(path);
  const parsed: unknown = body ? JSON.parse(body) : null;
  if (status >= 400) throw new Error(detailOf(parsed, status));
  return parsed;
}

/** One line per failed request: which reading is missing, and why. */
function failureLine(what: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${what}: ${message}`;
}

/** The query string a route needs, built from the values the user typed. */
function query(params: Record<string, string>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) search.set(key, value);
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

export type RecipeWikiState = {
  /** `loading` only before the first answer; a refresh keeps what it has. */
  status: "loading" | "ready" | "failed";
  /** True while any read is in flight, so the buttons can say so. */
  busy: boolean;
  entries: ContractEntry[];
  /** The engine's count for the current query. */
  total: number;
  exemplars: Exemplar[];
  rules: Rule[];
  /** Tags the project has exemplars under; empty when it has none. */
  tags: string[];
  /** The entry the detail pane reports on, by id. */
  selectedId: string;
  select: (id: string) => void;
  /** Requests that failed in the last refresh, in the engine's words. */
  errors: string[];
  /** The answer to the last "assemble" click; null until one is asked for. */
  context: AssembledContext | null;
  /** True while `recipe/context` is being assembled. */
  assembling: boolean;
  /** The assemble request's own failure, so the preview can retry alone. */
  contextError: string | null;
  assemble: (tag: string, budget: string) => void;
  /** Scripts the engine records as citing the selected entry, in its order. */
  citations: CitedScript[];
  /**
   * The citation read's failure, kept apart from an empty list: "nothing cites
   * this" and "the index could not be read" are different facts, and only one of
   * them may be shown as an empty state.
   */
  citationsError: string | null;
  reload: () => void;
};

export function useRecipeWiki(
  port: number | undefined,
  projectId: string,
  search: string,
): RecipeWikiState {
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [busy, setBusy] = useState(false);
  const [entries, setEntries] = useState<ContractEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [exemplars, setExemplars] = useState<Exemplar[]>([]);
  const [rules, setRules] = useState<Rule[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [context, setContext] = useState<AssembledContext | null>(null);
  const [assembling, setAssembling] = useState(false);
  const [contextError, setContextError] = useState<string | null>(null);
  const [citations, setCitations] = useState<CitedScript[]>([]);
  const [citationsError, setCitationsError] = useState<string | null>(null);
  const [token, setToken] = useState(0);
  const [settled, setSettled] = useState(search);

  const reload = useCallback(() => setToken((current) => current + 1), []);

  // A preview belongs to the project it was assembled for. Keeping it across a
  // project switch would show one project's prompt under another project's name.
  useEffect(() => {
    setContext(null);
    setContextError(null);
  }, [port, projectId]);

  // Typing is not a request: the field settles first, so the engine is asked
  // once per pause instead of once per keystroke.
  useEffect(() => {
    if (search === settled) return;
    const timer = window.setTimeout(() => setSettled(search), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [search, settled]);

  // The entries, the exemplars and the rules. Three independent reads, so one
  // broken reading cannot hold up the other two.
  useEffect(() => {
    if (!port || !projectId) {
      // Nothing to ask yet: the shell shows its own "starting" pane and only
      // renders this page once a port exists.
      setStatus("loading");
      return;
    }
    let cancelled = false;
    const base = projectBase(port, projectId);
    setBusy(true);

    void (async () => {
      const [contract, exemplarAnswer, ruleAnswer] = await Promise.allSettled([
        readJson(`${base}/recipe/contract${query({ q: settled })}`),
        readJson(`${base}/recipe/exemplars`),
        readJson(`${base}/recipe/rules`),
      ]);
      if (cancelled) return;

      const nextErrors = [
        contract.status === "rejected" ? failureLine("recipe/contract", contract.reason) : "",
        exemplarAnswer.status === "rejected"
          ? failureLine("recipe/exemplars", exemplarAnswer.reason)
          : "",
        ruleAnswer.status === "rejected" ? failureLine("recipe/rules", ruleAnswer.reason) : "",
      ].filter((line) => line.length > 0);

      const nextList =
        contract.status === "fulfilled" ? parseContractList(contract.value) : { entries: [], total: 0 };
      if (contract.status === "fulfilled") {
        setEntries(nextList.entries);
        setTotal(nextList.total);
      }
      if (exemplarAnswer.status === "fulfilled") setExemplars(parseExemplars(exemplarAnswer.value));
      if (ruleAnswer.status === "fulfilled") setRules(parseRules(ruleAnswer.value));

      // A selection that survived the search stays; otherwise the first row is
      // the detail until the user picks another.
      setSelectedId((current) =>
        current && nextList.entries.some((entry) => entry.id === current)
          ? current
          : (nextList.entries[0]?.id ?? ""),
      );
      setErrors(nextErrors);
      // The entry list is what this page is for: if that read failed there is
      // nothing to browse, and the failure is the page's answer.
      setStatus(contract.status === "rejected" ? "failed" : "ready");
      setBusy(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [port, projectId, settled, token]);

  const tags = useMemo(() => taskTagOptions(exemplars), [exemplars]);

  const select = useCallback((id: string) => setSelectedId(id), []);

  const assemble = useCallback(
    (tag: string, budget: string) => {
      if (!port || !projectId) return;
      const base = projectBase(port, projectId);
      setAssembling(true);
      void readJson(`${base}/recipe/context${query({ tag, budget })}`)
        .then((payload) => {
          const next = parseContext(payload);
          setContext(next);
          setContextError(next ? null : failureLine("recipe/context", "empty answer"));
        })
        .catch((error: unknown) => {
          setContext(null);
          setContextError(failureLine("recipe/context", error));
        })
        .finally(() => setAssembling(false));
    },
    [port, projectId],
  );

  // The selected entry's citations. Its own read because the question changes when
  // the selection does: folding it into the list effect would re-fetch the whole
  // book every time the user clicks another row.
  //
  // A failure clears the rows and sets `citationsError` — never an empty list with
  // no explanation, because the page would then say "no script cites this" about an
  // index it could not read.
  useEffect(() => {
    if (!port || !projectId || !selectedId) {
      setCitations([]);
      setCitationsError(null);
      return;
    }
    let cancelled = false;
    const base = projectBase(port, projectId);
    void readJson(`${base}/recipe/citations${query({ entry_id: selectedId })}`)
      .then((payload) => {
        if (cancelled) return;
        setCitations(parseCitations(payload).scripts);
        setCitationsError(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setCitations([]);
        setCitationsError(failureLine("recipe/citations", error));
      });
    return () => {
      cancelled = true;
    };
  }, [port, projectId, selectedId, token]);

  return {
    status,
    busy,
    entries,
    total,
    exemplars,
    rules,
    tags,
    selectedId,
    select,
    errors,
    context,
    assembling,
    contextError,
    assemble,
    citations,
    citationsError,
    reload,
  };
}

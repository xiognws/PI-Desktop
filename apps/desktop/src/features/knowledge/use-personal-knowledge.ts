import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";

/** A knowledge-book section: contract entries, exemplars or rules. */
export type KBEntry = {
  id: string;
  title: string;
  summary: string;
  detail: string;
  span?: string;
  tag?: string;
};

export type KBState = {
  status: "loading" | "ready" | "failed";
  entries: KBEntry[];
  total: number;
  error: string | null;
  reload: () => void;
};

type PayloadShape = {
  ok?: boolean;
  data?: {
    entries?: Array<Record<string, unknown>>;
    contract?: Array<Record<string, unknown>>;
    exemplars?: Array<Record<string, unknown>>;
    rules?: Array<Record<string, unknown>>;
    records?: Array<Record<string, unknown>>;
    sections?: Array<Record<string, unknown>>;
    total?: number;
  };
};

/**
 * Normalize every host payload shape into one list. The four wiki tabs answer
 * with different keys and different body fields; missing one here makes a tab
 * look empty even when the book has entries.
 */
function toEntries(data: PayloadShape["data"]): KBEntry[] {
  const rows =
    data?.records ?? data?.entries ?? data?.contract ??
    data?.exemplars ?? data?.rules ?? data?.sections ?? [];
  return rows.map((row, index) => ({
    id: String(row.id ?? index),
    title: String(row.title ?? row.name ?? row.section ?? row.task_tag ?? ""),
    summary: String(
      row.summary ?? row.description ?? row.excerpt ??
      row.service ?? row.did ?? row.source ?? row.task_tag ?? "",
    ),
    detail: String(
      row.detail ?? row.text ?? row.script ?? row.body_md ??
      row.content ?? row.body ?? "",
    ),
    span: row.span ? String(row.span)
      : row.module ? String(row.module)
      : row.record_type ? String(row.record_type)
      : undefined,
    tag: row.tag ? String(row.tag)
      : row.task_tag ? String(row.task_tag)
      : undefined,
  }));
}

/**
 * Read one section of the knowledge book through the host RPC.
 *
 * Two independent lines share this one implementation: `personal` (the chat
 * sidebar book, main database) and `project` (a registered project's database).
 * The host picks the store from `{scope, projectId}`; no filesystem path is
 * ever named here. `project` requires a projectId, and the host reports that
 * as an error if one is missing.
 */
export type KnowledgeScope = "personal" | "project";

export function usePersonalKnowledge(
  section: string,
  query: string,
  scope: KnowledgeScope = "personal",
  projectId?: string,
): KBState {
  const [state, setState] = useState<KBState>({
    status: "loading", entries: [], total: 0, error: null, reload: () => undefined,
  });
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    setState((prev) => ({ ...prev, status: "loading", error: null }));
    // A project scope without a selected project has nothing to ask the host;
    // the page shows its own "select a project" hint while this stays empty.
    if (scope === "project" && !projectId) {
      setState({ status: "ready", entries: [], total: 0, error: null, reload });
      return () => { cancelled = true; };
    }
    const method =
      section === "records" ? "knowledge.records.search"
      : section === "exemplars" ? "knowledge.recipe.exemplars"
      : section === "rules" ? "knowledge.recipe.rules"
      : "knowledge.recipe.contract";
    const params: Record<string, unknown> = { scope };
    if (scope === "project" && projectId) params.projectId = projectId;
    if (query) params.q = query;
    if (section === "records") params.limit = 100;
    api.knowledgeCall<PayloadShape>(method, params)
      .then((reply) => {
        if (cancelled) return;
        const entries = toEntries(reply?.data);
        setState({ status: "ready", entries, total: reply?.data?.total ?? entries.length, error: null, reload });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setState({
          status: "failed", entries: [], total: 0,
          error: error instanceof Error ? error.message : String(error),
          reload,
        });
      });
    return () => { cancelled = true; };
  }, [section, query, scope, projectId, nonce, reload]);

  return state;
}

/** One harvest pass over passing script runs, for the exemplars section. */
export async function harvestExemplars(
  scope: KnowledgeScope,
  projectId?: string,
): Promise<{ harvested: number; pruned: number }> {
  const params: Record<string, unknown> = { scope };
  if (scope === "project" && projectId) params.projectId = projectId;
  const reply = await api.knowledgeCall<{
    ok?: boolean;
    data?: { harvested?: number; pruned?: number };
  }>("knowledge.recipe.harvest", params);
  return {
    harvested: reply?.data?.harvested ?? 0,
    pruned: reply?.data?.pruned ?? 0,
  };
}

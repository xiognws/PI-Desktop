/**
 * Project list for the knowledge base scope selector.
 *
 * The PiPiAgent original read this through its autotest engine
 * (`autotest.projects.list`), which does not exist in PI-Desktop. The host's
 * own project registry is the same data, so this reads it directly and keeps
 * the two states the page renders: `loading` before the first answer, `ready`
 * with whatever arrived (an empty list is a real answer), and `failed` with a
 * reason the user can retry.
 */
import { useCallback, useEffect, useState } from "react";

import { api } from "../../lib/api";

export type KnowledgeProject = {
  /** Scope key: the value stored in the knowledge `project_id` column. */
  id: string;
  name: string;
  path: string;
};

export type KnowledgeProjectListState = {
  status: "loading" | "ready" | "failed";
  projects: KnowledgeProject[];
  error: string;
  reload: () => void;
};

export function useKnowledgeProjects(): KnowledgeProjectListState {
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [projects, setProjects] = useState<KnowledgeProject[]>([]);
  const [error, setError] = useState("");
  const [token, setToken] = useState(0);

  const reload = useCallback(() => setToken((current) => current + 1), []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { projects: rows } = await api.listProjects();
        if (cancelled) return;
        setProjects(
          rows.map((row) => ({
            id: String(row.id),
            name: row.name,
            path: row.path,
          })),
        );
        setError("");
        setStatus("ready");
      } catch (cause) {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setStatus("failed");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  return { status, projects, error, reload };
}

export function knowledgeProjectLabel(project: KnowledgeProject): string {
  return project.name || project.path;
}

/**
 * The project list's data, read from host-core through main.
 *
 * The list is the host's read now (ADR 0413 step B): `autotest.projects.list`
 * scans the projects root for `project.json`, the same files the engine's
 * `GET /api/projects` read, so the answer no longer depends on the engine's
 * loopback listener. The renderer still cannot read disk itself; main forwards
 * to the host.
 *
 * The port is still the gate for the page: the shell only renders this view
 * once the service is ready, and `loading` is what that state looks like here.
 *
 * Two states and neither is silent: `ready` with whatever arrived (an empty list
 * is an answer — a workspace with no projects), and `failed` with the reason,
 * retryable, because "the project list could not be read" and "there are no
 * projects" must not look the same.
 */

import { useCallback, useEffect, useState } from "react";
import { api } from "../../../../lib/api";
import { parseProjects, type ProjectRow } from "./project-list";

export type ProjectListState = {
  /** `loading` only before the first answer; a reload keeps what it has. */
  status: "loading" | "ready" | "failed";
  projects: ProjectRow[];
  /** The engine's word for the failure, empty while `ready`. */
  error: string;
  reload: () => void;
};

export function useProjectList(port: number | undefined): ProjectListState {
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [error, setError] = useState("");
  const [token, setToken] = useState(0);

  const reload = useCallback(() => setToken((current) => current + 1), []);

  useEffect(() => {
    if (!port) {
      setStatus("loading");
      return;
    }
    let cancelled = false;
    void api
      .autotestCall<{ projects?: unknown }>("autotest.projects.list")
      .then((payload) => {
        if (cancelled) return;
        setProjects(parseProjects(payload));
        setError("");
        setStatus("ready");
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setProjects([]);
        setError(reason instanceof Error ? reason.message : String(reason));
        setStatus("failed");
      });
    return () => {
      cancelled = true;
    };
  }, [port, token]);

  return { status, projects, error, reload };
}

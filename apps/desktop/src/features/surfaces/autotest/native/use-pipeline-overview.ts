/**
 * The pipeline overview's data, read from the loopback engine through main.
 *
 * The engine is a local HTTP service the main process supervises, but the
 * renderer is not on its origin and the service sends no CORS headers, so a
 * direct `fetch` from here fails with "Failed to fetch" — measured, not assumed.
 * Main reads the path and returns the body; the port stays in one place.
 *
 * The engine is a local HTTP service the main process supervises; the surface
 * already talks to it directly for the project name, and the workbench page does
 * the same from its own process. This hook keeps that pattern instead of adding
 * a second way to reach the same bytes: `http://127.0.0.1:<port>/api/projects/…`,
 * with the port coming from the store's `autotestService.port`.
 *
 * Three states, and none of them is silent: `loading` until the first answer,
 * `ready` with whatever arrived, and `failed` when nothing did. A partial answer
 * is `ready` with `errors` beside it — a missing count is worth showing next to
 * the six that arrived, and a request that fails must be visible and retryable
 * rather than rendering as "0 cases".
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../../../lib/api";
import {
  parseCaseCount,
  parseDocuments,
  parseRequirements,
  parseRunStatus,
  parseRuns,
  parseScriptCount,
  type EngineRunStatus,
  type PipelineInput,
} from "./pipeline-overview";

/** Everything one refresh reads except the selected run's status. */
type PipelineAssets = Omit<PipelineInput, "status">;

const NO_ASSETS: PipelineAssets = {
  requirements: [],
  documents: [],
  caseCount: 0,
  scriptCount: 0,
  runs: [],
};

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

export type PipelineOverviewState = {
  /** `loading` only before the first answer; a refresh keeps what it has. */
  status: "loading" | "ready" | "failed";
  /** True while a refresh is in flight, so the button can say so. */
  busy: boolean;
  input: PipelineInput;
  /** Requests that failed in the last refresh, in the engine's words. */
  errors: string[];
  /** The run whose stage and ledger the page reports on. */
  selectedRunId: string;
  selectRun: (runId: string) => void;
  reload: () => void;
};

export function usePipelineOverview(port: number | undefined, projectId: string): PipelineOverviewState {
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [busy, setBusy] = useState(false);
  const [assets, setAssets] = useState<PipelineAssets>(NO_ASSETS);
  const [runStatus, setRunStatus] = useState<EngineRunStatus | null>(null);
  const [assetErrors, setAssetErrors] = useState<string[]>([]);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState("");
  const [token, setToken] = useState(0);

  const reload = useCallback(() => setToken((current) => current + 1), []);

  // The project's assets and its run list. All five requests are independent, so
  // one slow or broken reading cannot hold up the other four.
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
      const [requirements, documents, cases, scripts, runs] = await Promise.allSettled([
        readJson(`${base}/requirements`),
        readJson(`${base}/knowledge/documents`),
        readJson(`${base}/cases`),
        readJson(`${base}/scripts`),
        readJson(`${base}/workflow/runs?limit=20`),
      ]);
      if (cancelled) return;

      const errors = [
        requirements.status === "rejected"
          ? failureLine("requirements", requirements.reason)
          : "",
        documents.status === "rejected"
          ? failureLine("knowledge/documents", documents.reason)
          : "",
        cases.status === "rejected" ? failureLine("cases", cases.reason) : "",
        scripts.status === "rejected" ? failureLine("scripts", scripts.reason) : "",
        runs.status === "rejected" ? failureLine("workflow/runs", runs.reason) : "",
      ].filter((line) => line.length > 0);

      const nextRuns = runs.status === "fulfilled" ? parseRuns(runs.value) : [];
      setAssets((current) => ({
        requirements:
          requirements.status === "fulfilled" ? parseRequirements(requirements.value) : current.requirements,
        documents: documents.status === "fulfilled" ? parseDocuments(documents.value) : current.documents,
        caseCount: cases.status === "fulfilled" ? parseCaseCount(cases.value) : current.caseCount,
        scriptCount: scripts.status === "fulfilled" ? parseScriptCount(scripts.value) : current.scriptCount,
        runs: runs.status === "fulfilled" ? nextRuns : current.runs,
      }));
      setAssetErrors(errors);
      // The newest run is the default subject; a selection that is still in the
      // list survives a refresh, so a re-read does not move the page under the
      // pointer.
      setSelectedRunId((current) =>
        current && nextRuns.some((run) => run.id === current) ? current : (nextRuns[0]?.id ?? ""),
      );
      setStatus(errors.length >= 5 ? "failed" : "ready");
      setBusy(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [port, projectId, token]);

  // The selected run's stage, ledger and results.
  useEffect(() => {
    if (!port || !projectId || !selectedRunId) {
      setRunStatus(null);
      setStatusError(null);
      return;
    }
    let cancelled = false;
    void readJson(`${projectBase(port, projectId)}/workflow/runs/${encodeURIComponent(selectedRunId)}/status`)
      .then((payload) => {
        if (cancelled) return;
        setRunStatus(parseRunStatus(payload));
        setStatusError(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setRunStatus(null);
        setStatusError(failureLine(`workflow/runs/${selectedRunId}/status`, error));
      });
    return () => {
      cancelled = true;
    };
  }, [port, projectId, selectedRunId, token]);

  const errors = useMemo(
    () => (statusError ? [...assetErrors, statusError] : assetErrors),
    [assetErrors, statusError],
  );
  const input = useMemo<PipelineInput>(
    () => ({ ...assets, status: runStatus }),
    [assets, runStatus],
  );

  const selectRun = useCallback((runId: string) => setSelectedRunId(runId), []);

  return { status, busy, input, errors, selectedRunId, selectRun, reload };
}

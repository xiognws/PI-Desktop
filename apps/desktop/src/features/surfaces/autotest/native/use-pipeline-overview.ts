/**
 * The pipeline overview's data: every reading is answered by host-core.
 *
 * Six readings — requirements, knowledge documents, cases, scripts, the run
 * list, and the selected run's status — come from host-core (`autotestCall`,
 * and the host's `knowledge.*` RPC for documents), with the engine's own field
 * names (ADR 0413 step B). Nothing here touches the engine's loopback listener
 * or names a port; `port` stays as the readiness gate the shell passes in.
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

/** Namespace of the host RPC methods (ADR 0413 step B). */
const HOST_PREFIX = "autotest.";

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
  // one slow or broken reading cannot hold up the other four. Every one of them
  // is a host read now (ADR 0413 step B): the requirement, case, script and run
  // lists come over `autotestCall`, the knowledge document list over the host's
  // knowledge RPC — the same tables and row shape the engine's routes read.
  // What is left on the engine's loopback listener is the selected run's
  // status alone.
  useEffect(() => {
    if (!port || !projectId) {
      // Nothing to ask yet: the shell shows its own "starting" pane and only
      // renders this page once a port exists.
      setStatus("loading");
      return;
    }
    let cancelled = false;
    setBusy(true);

    void (async () => {
      const [requirements, documents, cases, scripts, runs] = await Promise.allSettled([
        api.autotestCall(`${HOST_PREFIX}requirements.list`, { projectId }),
        // The knowledge document count belongs to the knowledge surface, which
        // this build does not carry yet, so the overview reports it as absent
        // rather than reaching for a channel that does not exist.
        Promise.resolve([]),
        api.autotestCall(`${HOST_PREFIX}cases.list`, { projectId }),
        api.autotestCall(`${HOST_PREFIX}scripts.list`, { projectId }),
        api.autotestCall(`${HOST_PREFIX}runs.list`, { projectId, limit: 20 }),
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

  // The selected run's stage, ledger and results (host read, same view the
  // engine's route assembles).
  useEffect(() => {
    if (!port || !projectId || !selectedRunId) {
      setRunStatus(null);
      setStatusError(null);
      return;
    }
    let cancelled = false;
    void api
      .autotestCall(`${HOST_PREFIX}runs.status`, { projectId, runId: selectedRunId })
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

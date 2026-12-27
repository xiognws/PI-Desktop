/**
 * The pipeline overview, read out of the engine's JSON.
 *
 * The page answers three questions about one project: how far the seven stages
 * have come, what the current run's stage is doing, and what the recent runs
 * were. Every one of them is a reading of the loopback engine
 * (`crates/autotest-core`, `GET /api/projects/{id}/…`), and this module is
 * where those readings turn into what a row says.
 *
 * It is pure and React-free on purpose: the mapping from engine payload to row
 * state is the part that can be wrong without anything looking broken — a step
 * that never ran rendering as done, a failing execution reading green — so it
 * is testable without a renderer. The payloads arrive as `unknown` because the
 * page talks HTTP: a field this file does not know about, or a shape that grew,
 * must degrade to "nothing to show" rather than throw inside a render.
 *
 * Copy is not decided here. Everything user-visible is an i18n key plus its
 * parameters, so the page owns the words and every locale stays complete.
 */

import { AUTOTEST_PIPELINE } from "../pipeline";

/** Which stage each sidebar path is evidence for, on the engine's ledger. */
const STAGE_TOOLS: Record<string, string> = {
  requirements: "",
  knowledge: "autotest_prd_parse",
  cases: "autotest_case_design",
  approvals: "autotest_case_review",
  scripts: "autotest_script_author",
  executions: "autotest_run_result",
  reports: "autotest_report",
};

/**
 * One step of a run's ledger.
 *
 * `status` is the engine's own vocabulary (`ok` / `failed` / …); it is compared
 * literally and never translated, because it is data that decides a row's tone.
 */
export type EngineStep = { tool: string; status: string; summary: string };

/** A script that ran and did not pass; the page lists a few verbatim. */
export type EngineFailure = { script: string; failure: string };

/** The assertion counts `GET …/runs/{id}/status` publishes under `execution`. */
export type EngineExecution = {
  total: number;
  pass: number;
  skip: number;
  fail: number;
  scripts: number;
  skeleton: number;
};

/** One row of `GET …/workflow/runs`. */
export type EngineRun = {
  id: string;
  requirementRef: string;
  stage: string;
  status: string;
  updatedAt: string;
};

/** The run the page is reporting on: its stage, its ledger, its results. */
export type EngineRunStatus = {
  runId: string;
  stage: string;
  status: string;
  steps: EngineStep[];
  execution: EngineExecution;
  failures: EngineFailure[];
  bugs: number;
};

/** Everything one refresh of the page collects, already parsed. */
export type PipelineInput = {
  /** Filenames of the project's uploaded requirement documents. */
  requirements: string[];
  /** What the knowledge base holds, by source filename. */
  documents: { filename: string; chunkCount: number }[];
  caseCount: number;
  scriptCount: number;
  runs: EngineRun[];
  status: EngineRunStatus | null;
};

/** `done` and `failed` are readings; `waiting` means "no evidence yet". */
export type PipelineRowState = "done" | "failed" | "waiting";

/** A sentence for the page: an i18n key and the values it interpolates. */
export type Phrase = {
  key: string;
  params?: Record<string, string | number>;
};

/** One of the seven rows, as the component renders it. */
export type PipelineRow = {
  /** The sidebar path this row opens; also its position in `AUTOTEST_PIPELINE`. */
  path: string;
  /** `01` … `07`, the numbering the sidebar and the status bar already share. */
  step: string;
  state: PipelineRowState;
  /** The one line under the name: what the engine says happened here. */
  evidence: Phrase;
  /** Scripts that failed, already clipped by the engine; at most three shown. */
  failures: EngineFailure[];
};

export const EMPTY_INPUT: PipelineInput = {
  requirements: [],
  documents: [],
  caseCount: 0,
  scriptCount: 0,
  runs: [],
  status: null,
};

const EMPTY_EXECUTION: EngineExecution = {
  total: 0,
  pass: 0,
  skip: 0,
  fail: 0,
  scripts: 0,
  skeleton: 0,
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

function asCount(value: unknown): number {
  const number = typeof value === "number" ? value : Number(asText(value));
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

/**
 * `{requirements: [...]}`.
 *
 * The list is the project's own uploads table; `filename` is what the knowledge
 * base keys on, which is why the two are joined by name rather than by id.
 */
export function parseRequirements(payload: unknown): string[] {
  return asArray(asRecord(payload).requirements)
    .map((item) => asText(asRecord(item).filename))
    .filter((name) => name.length > 0);
}

/**
 * `{ok, data: {documents: [...]}}` — the knowledge route wraps its answer in the
 * workflow envelope while `/requirements` does not, so both shapes are read.
 */
export function parseDocuments(payload: unknown): { filename: string; chunkCount: number }[] {
  const body = asRecord(payload);
  const documents = asArray(body.documents).length
    ? asArray(body.documents)
    : asArray(asRecord(body.data).documents);
  return documents
    .map((item) => {
      const document = asRecord(item);
      return {
        filename: asText(document.filename),
        chunkCount: asCount(document.chunk_count),
      };
    })
    .filter((document) => document.filename.length > 0);
}

/** `{cases: [...], total}` — the count the page shows is the list's length. */
export function parseCaseCount(payload: unknown): number {
  const body = asRecord(payload);
  const cases = asArray(body.cases);
  return cases.length || asCount(body.total);
}

/** `{scripts: [...], total}`. */
export function parseScriptCount(payload: unknown): number {
  const body = asRecord(payload);
  const scripts = asArray(body.scripts);
  return scripts.length || asCount(body.total);
}

/** `{ok, data: {runs: [...]}}`, newest first. */
export function parseRuns(payload: unknown): EngineRun[] {
  const body = asRecord(payload);
  const runs = asArray(asRecord(body.data).runs).length
    ? asArray(asRecord(body.data).runs)
    : asArray(body.runs);
  return runs
    .map((item) => {
      const run = asRecord(item);
      return {
        id: asText(run.id),
        requirementRef: asText(run.requirement_ref),
        stage: asText(run.stage),
        status: asText(run.status),
        updatedAt: asText(run.updated_at) || asText(run.created_at),
      };
    })
    .filter((run) => run.id.length > 0);
}

/**
 * `{ok, summary, data: {...}}` for one run.
 *
 * A run with no ledger yet is still a run: `steps` and `execution` come back
 * empty rather than making the whole answer unusable.
 */
export function parseRunStatus(payload: unknown): EngineRunStatus | null {
  const body = asRecord(payload);
  const data = Object.keys(asRecord(body.data)).length ? asRecord(body.data) : body;
  const runId = asText(data.run_id);
  if (!runId) return null;
  const execution = asRecord(data.execution);
  const steps = asArray(data.steps).map((item) => {
    const step = asRecord(item);
    return {
      tool: asText(step.tool),
      status: asText(step.status),
      summary: asText(step.summary),
    };
  });
  const failures = asArray(data.failures).map((item) => {
    const failure = asRecord(item);
    return {
      script: asText(failure.script_name),
      failure: asText(failure.failure),
    };
  });
  return {
    runId,
    stage: asText(data.stage),
    status: asText(data.status),
    steps,
    execution: {
      total: asCount(execution.total),
      pass: asCount(execution.pass),
      skip: asCount(execution.skip),
      fail: asCount(execution.fail),
      scripts: asCount(execution.scripts),
      skeleton: asCount(execution.scripts) ? asCount(execution.skeleton_cases) : 0,
    },
    failures: failures.filter((item) => item.script.length > 0 || item.failure.length > 0),
    bugs: asCount(data.bugs),
  };
}

/* --------------------------------------------------------------------- rows */

type ToolVerdict = "none" | "ok" | "failed";

/**
 * The newest ledger entry for one tool.
 *
 * A run re-runs stages, so the last entry wins: an earlier failure that a later
 * retry fixed must not leave the row red forever.
 */
function lastStepFor(steps: EngineStep[], tool: string): EngineStep | null {
  if (!tool) return null;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (steps[index].tool === tool) return steps[index];
  }
  return null;
}

function verdictFor(input: PipelineInput, path: string): ToolVerdict {
  const step = lastStepFor(input.status?.steps ?? [], STAGE_TOOLS[path] ?? "");
  if (!step) return "none";
  return step.status === "failed" ? "failed" : "ok";
}

function stateOf(verdict: ToolVerdict, hasArtefacts: boolean): PipelineRowState {
  if (verdict === "failed") return "failed";
  if (verdict === "ok" || hasArtefacts) return "done";
  return "waiting";
}

const NOT_RUN: Phrase = { key: "autotest.overview.evidence.notRun" };

/**
 * The seven rows, in the sidebar's order.
 *
 * The evidence differs per stage because the engine records different things:
 * ingestion is a fact about files, the rest are ledger entries, and execution
 * is the only one with assertion counts. Each branch states that difference
 * instead of flattening everything into "done / not done".
 */
export function buildPipelineRows(input: PipelineInput): PipelineRow[] {
  const ingested = input.requirements.filter((name) =>
    input.documents.some((document) => document.filename === name),
  ).length;
  const chunks = input.documents.reduce((sum, document) => sum + document.chunkCount, 0);
  const execution = input.status?.execution ?? EMPTY_EXECUTION;

  return AUTOTEST_PIPELINE.map((stage) => {
    const base = { path: stage.path, step: stage.step, failures: [] as EngineFailure[] };
    const verdict = verdictFor(input, stage.path);

    if (stage.path === "requirements") {
      const files = input.requirements.length;
      const state: PipelineRowState = files > 0 && ingested === files ? "done" : "waiting";
      return {
        ...base,
        state,
        evidence:
          files === 0
            ? { key: "autotest.overview.evidence.noRequirements" }
            : ingested < files
              ? {
                  key: "autotest.overview.evidence.requirementsMissing",
                  params: { files, missing: files - ingested },
                }
              : {
                  key: "autotest.overview.evidence.requirementsIngested",
                  params: { files, chunks },
                },
      };
    }

    if (stage.path === "cases") {
      return {
        ...base,
        state: stateOf(verdict, input.caseCount > 0),
        evidence:
          input.caseCount > 0
            ? { key: "autotest.overview.evidence.cases", params: { count: input.caseCount } }
            : verdict === "none"
              ? NOT_RUN
              : { key: "autotest.overview.evidence.stageOk" },
      };
    }

    if (stage.path === "scripts") {
      return {
        ...base,
        state: stateOf(verdict, input.scriptCount > 0),
        evidence:
          input.scriptCount > 0
            ? { key: "autotest.overview.evidence.scripts", params: { count: input.scriptCount } }
            : verdict === "none"
              ? NOT_RUN
              : { key: "autotest.overview.evidence.stageOk" },
      };
    }

    if (stage.path === "executions") {
      const ran = execution.total > 0;
      return {
        ...base,
        state: stateOf(execution.fail > 0 ? "failed" : verdict, ran),
        evidence: ran
          ? {
              key: "autotest.overview.evidence.execution",
              params: {
                total: execution.total,
                pass: execution.pass,
                skip: execution.skip,
                fail: execution.fail,
              },
            }
          : verdict === "none"
            ? NOT_RUN
            : { key: "autotest.overview.evidence.stageOk" },
        failures: (input.status?.failures ?? []).slice(0, 3),
      };
    }

    const step = lastStepFor(input.status?.steps ?? [], STAGE_TOOLS[stage.path] ?? "");
    return {
      ...base,
      state: stateOf(verdict, false),
      evidence:
        step && step.summary
          ? { key: "autotest.overview.evidence.stageSummary", params: { summary: step.summary } }
          : step
            ? { key: "autotest.overview.evidence.stageOk" }
            : NOT_RUN,
    };
  });
}

/** How many of the seven rows are done, for the summary strip. */
export function pipelineProgress(rows: PipelineRow[]): { done: number; total: number } {
  return { done: rows.filter((row) => row.state === "done").length, total: rows.length };
}

/** A run's stage and status, as the page prints them. */
export type RunStatusPhrase = { kind: "key"; key: string } | { kind: "raw"; text: string };

/**
 * `executed` + `running` is the engine's resting state after a successful
 * execution that has not been reported yet, so it reads as its own thing rather
 * than as "running" — the stage is over even though the run is not closed.
 */
export function runStatusPhrase(status: EngineRunStatus | null): RunStatusPhrase | null {
  if (!status) return null;
  if (status.stage === "executed" && status.status === "running") {
    return { kind: "key", key: "autotest.overview.run.awaitingReport" };
  }
  if (status.status === "done") return { kind: "key", key: "autotest.overview.run.done" };
  if (status.status === "running") return { kind: "key", key: "autotest.overview.run.running" };
  if (!status.status) return null;
  return { kind: "raw", text: status.status };
}

/**
 * A timestamp the engine wrote, shortened for a 12px row.
 *
 * The engine writes two shapes — `2026-01-01T09:30:00` from `now()` and
 * `2026-01-01 09:30:00` from SQLite's `CURRENT_TIMESTAMP`, whose zone depends on
 * the build — so this trims instead of re-interpreting. Showing the engine's own
 * digits beats showing a confidently wrong local time.
 */
export function runTimestamp(value: string): string {
  const trimmed = value.trim().replace("T", " ");
  if (!trimmed) return "";
  return trimmed.slice(0, 16);
}

/**
 * i18n key for a row's name and hint.
 *
 * The sidebar list carries plain names (it is drawn where no translator runs);
 * the page speaks every locale, so the two lists are joined here by path. A
 * path without a key falls back to the path itself, which is at least the name
 * of the view.
 */
export const STEP_LABEL_KEYS: Record<string, string> = {
  requirements: "autotest.overview.step.requirements",
  knowledge: "autotest.overview.step.knowledge",
  cases: "autotest.overview.step.cases",
  approvals: "autotest.overview.step.approvals",
  scripts: "autotest.overview.step.scripts",
  executions: "autotest.overview.step.executions",
  reports: "autotest.overview.step.reports",
};

export const STEP_HINT_KEYS: Record<string, string> = {
  requirements: "autotest.overview.hint.requirements",
  knowledge: "autotest.overview.hint.knowledge",
  cases: "autotest.overview.hint.cases",
  approvals: "autotest.overview.hint.approvals",
  scripts: "autotest.overview.hint.scripts",
  executions: "autotest.overview.hint.executions",
  reports: "autotest.overview.hint.reports",
};

export function stepLabelKey(path: string): string {
  return STEP_LABEL_KEYS[path] ?? path;
}

export function stepHintKey(path: string): string {
  return STEP_HINT_KEYS[path] ?? path;
}

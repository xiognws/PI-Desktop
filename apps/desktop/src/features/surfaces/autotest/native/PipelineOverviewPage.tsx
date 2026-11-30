/**
 * The AutoTest pipeline overview — the first page the client draws itself.
 *
 * The workbench's Pipeline view answered one question — "where has this
 * project got to?" — with a wall of controls for every stage of the run. While
 * the rest of the surface is still the embedded Vue app, the client owns this
 * one page and answers the same question with the window's own vocabulary: the
 * seven stages in the sidebar's order, the state the engine actually recorded
 * for each, and the recent runs.
 *
 * It is read-only on purpose. Starting a stage is a long-running action the
 * workbench already drives, and half-migrating it would leave two places that
 * can start the same run; the row's "open" link takes the user to the page that
 * still owns that action.
 *
 * Everything visible comes from `components/ui.tsx` and is worded by i18n; the
 * engine's numbers come from `usePipelineOverview`, and the decisions about what
 * a row says come from `pipeline-overview.ts`.
 */

import { useTranslation } from "react-i18next";
import { Button, Badge, Panel, Select, TooltipButton } from "../../../../components/ui";
import { IconChevronRight, IconRefresh } from "../../../../components/icons";
import {
  buildPipelineRows,
  pipelineProgress,
  runStatusPhrase,
  runTimestamp,
  stepHintKey,
  stepLabelKey,
  type EngineRun,
  type PipelineRow,
  type PipelineRowState,
} from "./pipeline-overview";
import { usePipelineOverview } from "./use-pipeline-overview";

const STATE_LABEL_KEYS: Record<PipelineRowState, string> = {
  done: "autotest.overview.state.done",
  failed: "autotest.overview.state.failed",
  waiting: "autotest.overview.state.waiting",
};

const STATE_TONES: Record<PipelineRowState, "neutral" | "success" | "error"> = {
  done: "success",
  failed: "error",
  waiting: "neutral",
};

/** One of the seven rows: number, name, what the engine recorded, way in. */
function PipelineStepRow({
  row,
  onOpen,
}: {
  row: PipelineRow;
  onOpen: (path: string) => void;
}) {
  const { t } = useTranslation();
  const evidence = t(row.evidence.key, row.evidence.params);
  return (
    <li className="autotest-native-step" data-state={row.state} data-path={row.path}>
      <span className="autotest-native-step-seq">{row.step}</span>
      <div className="autotest-native-step-body">
        <div className="autotest-native-step-head">
          <span className="autotest-native-step-name">{t(stepLabelKey(row.path))}</span>
          <Badge tone={STATE_TONES[row.state]}>{t(STATE_LABEL_KEYS[row.state])}</Badge>
        </div>
        <p className="autotest-native-step-hint">{t(stepHintKey(row.path))}</p>
        <p className="autotest-native-step-evidence">{evidence}</p>
        {row.failures.length ? (
          <ul className="autotest-native-failures">
            {row.failures.map((failure) => (
              <li key={`${failure.script}:${failure.failure}`}>
                <span className="autotest-native-failure-name">{failure.script}</span>
                <span className="autotest-native-failure-detail">{failure.failure}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="autotest-native-open"
        data-nav={`autotest-overview-open-${row.path}`}
        onClick={() => onOpen(row.path)}
      >
        {t("autotest.overview.open")}
        <IconChevronRight size={13} />
      </Button>
    </li>
  );
}

/** The engine's own words for a run, since a run row is data, not prose. */
function RunLine({ run, current }: { run: EngineRun; current: boolean }) {
  const { t } = useTranslation();
  const stage = run.stage || t("autotest.overview.run.noStage");
  const status = run.status || t("autotest.overview.run.noStatus");
  return (
    <li className="autotest-native-run" data-run={run.id} data-current={current ? "true" : undefined}>
      <span className="autotest-native-run-id">{run.id}</span>
      <span className="autotest-native-run-ref">
        {run.requirementRef || t("autotest.overview.run.noRequirement")}
      </span>
      <span className="autotest-native-run-stage">
        {stage} · {status}
      </span>
      <span className="autotest-native-run-time">{runTimestamp(run.updatedAt)}</span>
    </li>
  );
}

export function PipelineOverviewPage({
  port,
  projectId,
  onOpen,
}: {
  /** The engine's loopback port, from the surface's service snapshot. */
  port: number | undefined;
  projectId: string;
  /** Take the workbench to one of its own views. */
  onOpen: (path: string) => void;
}) {
  const { t } = useTranslation();
  const overview = usePipelineOverview(port, projectId);
  const rows = buildPipelineRows(overview.input);
  const progress = pipelineProgress(rows);
  const runStatus = overview.input.status;
  const runLabel = runStatusPhrase(runStatus);
  const percent = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;

  if (!projectId) {
    return (
      <div className="autotest-native">
        <p className="autotest-native-placeholder" role="status">
          {t("autotest.overview.noProject")}
        </p>
      </div>
    );
  }

  if (overview.status === "loading") {
    return (
      <div className="autotest-native" aria-busy>
        <p className="autotest-native-placeholder" role="status">
          {t("autotest.overview.loading")}
        </p>
      </div>
    );
  }

  if (overview.status === "failed") {
    return (
      <div className="autotest-native">
        <Panel className="autotest-native-notice">
          <p className="autotest-native-notice-title">{t("autotest.overview.failedTitle")}</p>
          <p className="autotest-native-notice-detail">
            {overview.errors[0] || t("autotest.overview.failedDetail")}
          </p>
          <Button type="button" variant="secondary" size="sm" onClick={overview.reload}>
            {t("autotest.overview.retry")}
          </Button>
        </Panel>
      </div>
    );
  }

  return (
    <div className="autotest-native">
      <div className="autotest-native-inner">
        <header className="autotest-native-head">
          <div className="autotest-native-head-copy">
            <h2 className="autotest-native-title">{t("autotest.overview.title")}</h2>
            <p className="autotest-native-lede">{t("autotest.overview.lede")}</p>
          </div>
          <div className="autotest-native-head-actions">
            <Select
              className="autotest-native-picker"
              aria-label={t("autotest.overview.run.pick")}
              value={overview.selectedRunId}
              disabled={overview.input.runs.length === 0}
              onChange={(event) => overview.selectRun(event.target.value)}
            >
              {overview.input.runs.length === 0 ? (
                <option value="">{t("autotest.overview.run.none")}</option>
              ) : null}
              {overview.input.runs.map((run) => (
                <option key={run.id} value={run.id}>
                  {run.id}
                </option>
              ))}
            </Select>
            <TooltipButton
              type="button"
              className="icon-btn icon-btn-square"
              tooltip={t("autotest.overview.refresh")}
              ariaLabel={t("autotest.overview.refresh")}
              disabled={overview.busy}
              data-nav="autotest-overview-refresh"
              onClick={overview.reload}
            >
              <IconRefresh size={15} />
            </TooltipButton>
          </div>
        </header>

        {overview.errors.length ? (
          <div className="autotest-native-errors" role="alert">
            <p className="autotest-native-errors-title">{t("autotest.overview.partialTitle")}</p>
            <ul>
              {overview.errors.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            <Button type="button" variant="secondary" size="sm" onClick={overview.reload}>
              {t("autotest.overview.retry")}
            </Button>
          </div>
        ) : null}

        <Panel className="autotest-native-summary">
          <div className="autotest-native-summary-row">
            <span className="autotest-native-progress-label">
              {t("autotest.overview.progress", {
                done: progress.done,
                total: progress.total,
              })}
            </span>
            <span className="autotest-native-progress-value">{percent}%</span>
          </div>
          <div className="autotest-native-progress" aria-hidden>
            <span className="autotest-native-progress-fill" style={{ width: `${percent}%` }} />
          </div>
          <p className="autotest-native-summary-run">
            {runStatus ? (
              <>
                <span className="autotest-native-run-id">{runStatus.runId}</span>
                <span className="autotest-native-summary-sep">·</span>
                <span>{runStatus.stage || t("autotest.overview.run.noStage")}</span>
                {runLabel ? (
                  <>
                    <span className="autotest-native-summary-sep">·</span>
                    <span>{runLabel.kind === "key" ? t(runLabel.key) : runLabel.text}</span>
                  </>
                ) : null}
                {runStatus.bugs > 0 ? (
                  <>
                    <span className="autotest-native-summary-sep">·</span>
                    <span>{t("autotest.overview.run.bugs", { count: runStatus.bugs })}</span>
                  </>
                ) : null}
              </>
            ) : (
              t("autotest.overview.run.none")
            )}
          </p>
        </Panel>

        <ol className="autotest-native-steps" data-nav="autotest-overview-steps">
          {rows.map((row) => (
            <PipelineStepRow key={row.path} row={row} onOpen={onOpen} />
          ))}
        </ol>

        <section className="autotest-native-runs" aria-labelledby="autotest-overview-recent">
          <div className="autotest-native-runs-head">
            <h3 id="autotest-overview-recent">{t("autotest.overview.recent.title")}</h3>
            <span className="autotest-native-runs-count">{overview.input.runs.length}</span>
          </div>
          {overview.input.runs.length === 0 ? (
            <p className="autotest-native-placeholder">{t("autotest.overview.recent.empty")}</p>
          ) : (
            <ul className="autotest-native-run-list">
              {overview.input.runs.map((run) => (
                <RunLine key={run.id} run={run} current={run.id === overview.selectedRunId} />
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

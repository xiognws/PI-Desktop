import { useTranslation } from "react-i18next";
import type { SupervisorWorkItem, SupervisorWorkItemStage } from "../lib/api";
import { Button } from "./ui";

/** Every stage the kernel can derive, and the label a card shows for it. */
const STAGE_LABEL: Record<SupervisorWorkItemStage, string> = {
  queued: "workItems.stageQueued",
  working: "workItems.stageWorking",
  idle: "workItems.stageIdle",
  awaiting_review: "workItems.stageAwaitingReview",
  failed: "workItems.stageFailed",
  stopped: "workItems.stageStopped",
};

/** How much of a report a row shows before the text is cut. */
const REPORT_TAIL = 240;

function tail(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= REPORT_TAIL) return trimmed;
  return "…" + trimmed.slice(trimmed.length - REPORT_TAIL);
}

/**
 * The supervised work items, one row each: what it is, what stage it is in, and
 * the last thing the worker said.
 *
 * Presentational on purpose. The stage arrives derived from the kernel's own facts,
 * so this file never decides what an item is doing — it only names it. The one
 * action is Stop, because a row that cannot be stopped is a status light with no
 * switch next to it.
 *
 * The rows reuse the dock's task-row shape rather than inventing a second one: one
 * band that ellipsizes the title (full text in `title`), the report below it, and
 * the stage in `data-state` so the existing state styling applies.
 */
export function WorkItemsPanel({
  items,
  stoppingId,
  onStop,
}: {
  items: readonly SupervisorWorkItem[];
  stoppingId: string | null;
  onStop: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="task-list">
      {items.map((item) => {
        const stopped = item.stage === "stopped";
        const meta = [
          t(STAGE_LABEL[item.stage] ?? "workItems.stageQueued"),
          t("workItems.eventCount", { count: item.events }),
          item.stopReason,
          item.rule ? t("workItems.startedBy", { rule: item.rule }) : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <div key={item.id} className="task-row" data-state={item.stage}>
            <div className="task-band">
              <div className="task-main">
                <span className="task-state" aria-hidden />
                <span className="task-command" title={item.title}>
                  {item.title}
                </span>
                <span className="task-meta">{meta}</span>
              </div>
              {stopped ? null : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="task-action is-stop"
                  disabled={stoppingId === item.id}
                  aria-label={t("workItems.stopAria", { title: item.title })}
                  onClick={() => onStop(item.id)}
                >
                  {t("workItems.stop")}
                </Button>
              )}
            </div>
            {item.report ? (
              <p className="task-output" title={item.report.text}>
                {tail(item.report.text)}
              </p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

import { memo, useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { DiffHunk, UiMessage } from "@pi-workspace/shared";
import { IconArrowUpRight, IconCheck, IconChevronDown, IconChevronRight, IconCopy } from "../../../components/icons";
import { Button, cx, TooltipButton } from "../../../components/ui";
import { ReviewChangeDetails } from "../../../components/ReviewChangeCard";
import { ReviewFileIcon } from "../../../components/ReviewFileIcon";
import { reviewFilePathLabel } from "../../../lib/review-history";
import { requestReviewFocus } from "../../../lib/review-focus-request";
import {
  summarizeTurnChanges,
  type TurnChangedFile,
} from "../../../lib/turn-changed-files";
import { toolWorkPanelTab } from "../../../lib/work-panel-tabs";
import { useSlotSessionId } from "../../../plugins/renderer-slots/use-slots";
import { useAppStore } from "../../../stores/app-store";
import { useCopy } from "../../../components/Markdown";
import { useAutomaticDisclosure, disclosureKey } from "./disclosure";
import "../../../styles/turn-changes.css";

function Counts({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="turn-changes-counts diff-counts" aria-hidden>
      {additions > 0 && <span className="diff-count-add">+{additions}</span>}
      {deletions > 0 && <span className="diff-count-del">−{deletions}</span>}
    </span>
  );
}

/** The leading coordinates of a hunk: `@@ -a,b +c,d @@`. */
function hunkStart(header: string): { old: number; new: number } {
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(header);
  return { old: Number(match?.[1]) - 1, new: Number(match?.[2]) - 1 };
}

/**
 * The number of unchanged lines between this hunk and the previous one, the way
 * an editor hides the untouched region between two hunks. Absent for the first
 * hunk, or when the two hunks touch.
 */
function unchangedBefore(hunks: readonly DiffHunk[], index: number): number {
  if (index === 0) return 0;
  const current = hunkStart(hunks[index].header);
  const previous = hunks[index - 1];
  const previousNew = hunkStart(previous.header).new
    + previous.lines.filter((line) => line.type !== "del").length;
  return Math.max(0, current.new - previousNew);
}

function reviewDiffFromMessage(message: UiMessage): string {
  const details = (message.toolResult as { details?: { review?: { hunks?: DiffHunk[] } } } | undefined)?.details;
  const hunks = Array.isArray(details?.review?.hunks) ? details.review.hunks : [];
  return hunks
    .map((hunk) => [
      hunk.header,
      ...hunk.lines.map((line) =>
        `${line.type === "add" ? "+" : line.type === "del" ? "-" : " "}${line.text}`),
    ].join("\n"))
    .join("\n");
}

const TurnChangedFileRow = memo(function TurnChangedFileRow({
  file,
  sessionId,
  defaultOpen,
}: {
  file: TurnChangedFile;
  sessionId?: string;
  defaultOpen: boolean;
}) {
  const { t } = useTranslation();
  const openTabForSession = useAppStore((state) => state.openWorkPanelTabForSession);
  const openTab = useAppStore((state) => state.openWorkPanelTab);
  const { copied, copy } = useCopy();
  const bodyId = useId();
  const disclosure = useAutomaticDisclosure(
    defaultOpen,
    undefined,
    disclosureKey("turn-file", sessionId ?? "", file.messages[0]?.id ?? file.path),
  );

  const openReview = () => {
    requestReviewFocus(file.snapshotIds, { expand: true, sessionId });
    const tab = toolWorkPanelTab("review");
    if (sessionId) openTabForSession(sessionId, tab);
    else openTab(tab);
  };

  const status = t(`panel.review.status.${file.status}`);
  const counts = { status, path: file.path, additions: file.additions, deletions: file.deletions };
  const rolledBackSuffix = file.rolledBack ? ` · ${t("panel.review.rolledBack")}` : "";
  const toggleLabel = `${t(disclosure.open ? "chat.reviewChangeHide" : "chat.reviewChangeShow", counts)}${rolledBackSuffix}`;
  const reviewLabel = `${t("chat.turnChangesOpen", counts)}${rolledBackSuffix}`;
  const diffText = disclosure.open
    ? file.messages.map(reviewDiffFromMessage).filter(Boolean).join("\n")
    : "";

  return (
    <li className={cx("turn-changes-file", disclosure.open && "open")}
      data-status={file.status}
      data-rolled-back={file.rolledBack || undefined}>
      <div className="turn-changes-file-head">
        <Button
          ref={disclosure.titleRef}
          type="button"
          variant="ghost"
          className="turn-changes-file-header"
          aria-expanded={disclosure.open}
          aria-controls={bodyId}
          aria-label={toggleLabel}
          title={toggleLabel}
          onClick={disclosure.toggle}
        >
          <span className="turn-changes-caret" aria-hidden>
            {disclosure.open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
          </span>
          <ReviewFileIcon path={file.path} />
          <span className="turn-changes-path" data-outside-path={reviewFilePathLabel(file.path) !== file.path || undefined}>
            {reviewFilePathLabel(file.path)}
          </span>
          <Counts additions={file.additions} deletions={file.deletions} />
        </Button>
        <TooltipButton
          className="icon-btn turn-changes-open"
          tooltip={reviewLabel}
          ariaLabel={reviewLabel}
          onClick={openReview}
        >
          <IconArrowUpRight size={13} />
        </TooltipButton>
      </div>
      {disclosure.open ? (
        <div ref={disclosure.bodyRef} id={bodyId} className="turn-changes-file-body" {...disclosure.bodyEvents}>
          {file.rolledBack ? (
            <div className="turn-changes-note">{t("panel.review.rolledBack")}</div>
          ) : null}
          {file.messages.map((message) => (
            <div className="turn-changes-record" key={message.id}>
              {/* Rendered from the message-owned hunks: no context refetch, so an
                  expanded row paints the diff at once instead of a loading note.
                  The trailing shortcut opens the Review panel for anything more. */}
              <ReviewChangeDetails
                message={message}
                compact
                numbered
                actions={false}
                renderGap={unchangedBefore}
              />
            </div>
          ))}
          {diffText ? (
            <div className="turn-changes-file-actions">
              <button
                type="button"
                className={cx("review-change-copy", copied && "copied")}
                onClick={() => copy(diffText)}
                title={t("chat.copy")}
              >
                {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
                {copied ? t("chat.copied") : t("chat.copy")}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
});

/**
 * The turn's changed files, the way Qoder ends an edit turn: a quiet heading,
 * then one row per file (`path +N −M`), and a row opens in place to the
 * numbered diff of what the turn did to that file, with untouched regions
 * folded to a count. The trailing shortcut jumps to the Review panel.
 *
 * Everything comes from the turn's message-owned review records; no capture,
 * IPC, or persistence change.
 */
export const TurnChangesCard = memo(function TurnChangesCard({
  tools,
  defaultOpenPath,
}: {
  tools: readonly UiMessage[];
  /** One file's diff shown open on first paint; every other row stays collapsed. */
  defaultOpenPath?: string;
}) {
  const { t } = useTranslation();
  const sessionId = useSlotSessionId();
  const summary = useMemo(() => summarizeTurnChanges(tools), [tools]);
  if (summary.files.length === 0) return null;

  return (
    <section className="turn-changes-card" aria-label={t("chat.turnChangesLabel")}>
      <div className="turn-changes-head">
        <span className="turn-changes-title">{t("chat.turnChangesTitle")}</span>
        <span className="turn-changes-meta">
          {t("chat.toolChipFiles", { count: summary.files.length })}
        </span>
        <span className="turn-changes-total" aria-label={t("chat.reviewChangeCounts", summary)}>
          <Counts additions={summary.additions} deletions={summary.deletions} />
        </span>
      </div>
      <ul className="turn-changes-files">
        {summary.files.map((file) => (
          <TurnChangedFileRow
            key={file.path}
            file={file}
            sessionId={sessionId}
            defaultOpen={file.path === defaultOpenPath}
          />
        ))}
      </ul>
    </section>
  );
});

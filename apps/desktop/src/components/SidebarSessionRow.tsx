import {
  createContext, memo, useContext, useLayoutEffect, useRef,
  type DragEvent, type MouseEvent, type ReactNode, type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import type { SessionWorktreeSummary } from "@pi-desktop/shared";
import { CreatorControl } from "../features/sessions/SidebarCollaborationList";
import { WorktreeBadge } from "../features/worktree/WorktreeSidebarParts";
import { useSessionTimeAnchor } from "../hooks/use-session-time-anchor";
import { formatSessionLastReplyDate } from "../lib/sidebar-session-date";
import type { SidebarSessionStatus } from "../lib/sidebar-session-status";
import type { SessionStatusView } from "../features/chat/session-status/session-status-view";
import { SessionStatusDot, SessionStatusLabel } from "./SessionStatusDot";
import { IconCheck, IconCircleAlert, IconMore, IconPin } from "./icons";
import { TooltipButton, cx } from "./ui";

export type SidebarRowActions = {
  beginSessionDrag: (event: DragEvent<HTMLDivElement>, id: string) => void;
  endSessionDrag: () => void;
  select: (event: MouseEvent, id: string, temporary: boolean) => void;
  contextMenu: (event: MouseEvent<HTMLDivElement>, id: string) => void;
  toggleMenu: (event: MouseEvent<HTMLButtonElement>, id: string) => void;
  scheduleSessionPrefetch: (id: string) => void;
  cancelSessionPrefetch: () => void;
  prefetchSession: (id: string) => Promise<unknown>;
  showSessionHoverCard: (id: string, target: HTMLElement, temporary: boolean) => void;
  scheduleSessionHoverCardHide: () => void;
};

const RowActions = createContext<RefObject<SidebarRowActions> | null>(null);

export function SidebarBody({ actions, children, onScroll }: {
  actions: SidebarRowActions;
  children: ReactNode;
  onScroll: () => void;
}) {
  const latest = useRef(actions);
  useLayoutEffect(() => { latest.current = actions; }, [actions]);
  return (
    <RowActions.Provider value={latest}>
      <div className="sidebar-body no-drag" onScroll={onScroll}>{children}</div>
    </RowActions.Provider>
  );
}

type RowProps = {
  id: string;
  title: string;
  active: boolean;
  selected: boolean;
  dragging: boolean;
  draggable: boolean;
  deleting: boolean;
  pinned: boolean;
  archived: boolean;
  temporary: boolean;
  recentProject: boolean;
  owningProject?: string;
  native: boolean;
  remote: boolean;
  remoteHostLabel?: string;
  branch?: string;
  worktreeStatus?: SessionWorktreeSummary["status"];
  setupStatus?: SessionWorktreeSummary["setupStatus"];
  view: SessionStatusView;
  menuOpen: boolean;
  hovered: boolean;
  updatedAt?: string;
  creator: boolean;
};

/**
 * Label for every state the dot in front of a session title can show.
 *
 * Kept as a complete map rather than a conditional chain: a state added to
 * `SidebarSessionStatus` without a label is a type error here, instead of quietly
 * borrowing the last branch's text in the UI.
 */
const STATUS_LABEL_KEYS: Record<SidebarSessionStatus, string> = {
  permission: "nav.sessionPermission",
  ask: "nav.sessionNeedsInput",
  plan: "nav.sessionPlanApproval",
  running: "nav.sessionRunning",
  queued: "nav.sessionQueued",
  selected: "nav.sessionSelected",
  interrupted: "nav.sessionInterrupted",
  failed: "nav.sessionFailed",
  completed: "nav.sessionCompleted",
};

const STATUS_LABEL_FALLBACKS: Record<SidebarSessionStatus, string> = {
  permission: "Waiting for your approval",
  ask: "Waiting for your answer",
  plan: "Waiting for plan approval",
  running: "In progress",
  queued: "Prompts queued",
  selected: "Selected",
  interrupted: "Interrupted",
  failed: "Failed",
  completed: "Completed",
};

export const SidebarSessionRow = memo(function SidebarSessionRow({
  id, title, active, selected, dragging, draggable, deleting, pinned, archived, temporary,
  recentProject, owningProject, native, remote, remoteHostLabel, branch, worktreeStatus,
  setupStatus, view, menuOpen, hovered, updatedAt, creator,
}: RowProps) {
  const { t, i18n } = useTranslation();
  const actions = useContext(RowActions);
  if (!actions) throw new Error("Sidebar session row requires a row provider");
  const { status, dot, leadDot, trailingStatus, activityLabels } = view;
  const statusLabel = status
    ? t(STATUS_LABEL_KEYS[status], { defaultValue: STATUS_LABEL_FALLBACKS[status] })
    : undefined;
  const dotLabels = {
    backgroundRunning: t("nav.sessionBackground", { defaultValue: "Background job" }),
    delegatingSubagents: view.activeSubagents > 0
      ? t("nav.sessionDelegatingCount", {
          defaultValue: "{{count}} subagents",
          count: view.activeSubagents,
        })
      : t("nav.sessionSubagents", { defaultValue: "Subagents running" }),
    draftSession: t("nav.sessionSelected", { defaultValue: "Draft" }),
    finishedUnread: t("nav.sessionCompleted", { defaultValue: "Finished — unread" }),
    needsInput: t("nav.sessionNeedsInput", { defaultValue: "Needs your input" }),
    sessionRunning: t("nav.sessionRunning", { defaultValue: "In progress" }),
    waitingForAnswer: t("nav.sessionNeedsInput", { defaultValue: "Waiting for your answer" }),
  };
  const menuLabel = t("nav.sessionActions", { defaultValue: "Session actions" });
  const now = useSessionTimeAnchor(Boolean(updatedAt));
  const lastReplyDate = updatedAt
    ? formatSessionLastReplyDate(updatedAt, new Date(now), i18n.resolvedLanguage ?? i18n.language)
    : "";
  return (
    <div
      className={`thread-item ${active ? "active" : ""} ${archived ? "archived" : ""} ${dragging ? "is-dragging" : ""} ${selected ? "selected" : ""} ${recentProject ? "recent-project-session" : ""}`}
      data-sidebar-session-row={id}
      draggable={draggable}
      onDragStart={event => {
        if (!draggable) event.preventDefault();
        else actions.current.beginSessionDrag(event, id);
      }}
      onDragEnd={() => actions.current.endSessionDrag()}
      onClick={event => {
        const target = event.target;
        if (!(target instanceof Element) || !event.currentTarget.contains(target) || target.closest("button, [data-action]")) return;
        actions.current.select(event, id, temporary);
      }}
      onContextMenu={event => {
        if (event.target instanceof Node && !event.currentTarget.contains(event.target)) return;
        event.preventDefault();
        event.stopPropagation();
        if (!deleting) actions.current.contextMenu(event, id);
      }}
    >
      {leadDot ? (
        // The same absolute lead slot the legacy mark occupies, so a row using
        // the 8-state dot does not indent its title two pixels further than
        // its neighbours.
        <span className="thread-item-status">
          <SessionStatusDot state={dot} labels={dotLabels} />
        </span>
      ) : status ? (
        <span className={`thread-item-status ${status}`} aria-label={statusLabel} title={statusLabel}>
          {status === "completed" ? <IconCheck size={10} aria-hidden /> : null}
          {status === "failed" ? <IconCircleAlert size={11} aria-hidden /> : null}
          {status === "interrupted" ? <IconCircleAlert size={11} aria-hidden /> : null}
        </span>
      ) : null}
      <button
        type="button"
        className="thread-item-main"
        onPointerEnter={() => actions.current.scheduleSessionPrefetch(id)}
        onPointerLeave={() => actions.current.cancelSessionPrefetch()}
        onFocus={event => {
          if (event.currentTarget.matches(":focus-visible")) void actions.current.prefetchSession(id).catch(() => undefined);
        }}
        onMouseEnter={event => actions.current.showSessionHoverCard(id, event.currentTarget, temporary)}
        onMouseLeave={() => actions.current.scheduleSessionHoverCardHide()}
        onFocusCapture={event => actions.current.showSessionHoverCard(id, event.currentTarget, temporary)}
        onBlur={() => actions.current.scheduleSessionHoverCardHide()}
        onClick={event => actions.current.select(event, id, temporary)}
        aria-current={active ? "page" : undefined}
        aria-describedby={hovered ? `session-hover-${id}` : undefined}
      >
        {pinned && <IconPin size={11} className="thread-item-pin" aria-hidden />}
        {native && <span className="thread-item-source" title={t("liveVoice.sessionSource.pi-native")}>Pi</span>}
        {remote && <span className="thread-item-source" title={remoteHostLabel}>{t("remote:remote")}</span>}
        {worktreeStatus && branch !== undefined && (
          <WorktreeBadge worktree={{ branch, status: worktreeStatus, setupStatus }} sessionId={id} />
        )}
        <span className="thread-item-title">{deleting ? t("nav.deletingTask", { title }) : title}</span>
        {trailingStatus ? (
          <SessionStatusLabel
            text={t(trailingStatus.key, {
              defaultValue: trailingStatus.fallback,
              ...trailingStatus.values,
            })}
            tone={trailingStatus.tone}
          />
        ) : null}
        {activityLabels.map((label) => (
          <SessionStatusLabel
            key={label.key}
            text={t(label.key, {
              defaultValue: label.fallback,
              ...label.values,
            })}
            tone={label.tone}
          />
        ))}
      </button>
      {creator && <CreatorControl slot="counts" />}
      <div className={cx("thread-item-meta", menuOpen && "is-menu-open")}>
        {owningProject !== undefined && (
          <span className="thread-item-project" title={recentProject ? owningProject : undefined}>{owningProject}</span>
        )}
        {lastReplyDate && <span className="thread-item-last-reply">{lastReplyDate}</span>}
        <TooltipButton
          type="button"
          className="thread-item-more"
          data-action="session-menu"
          aria-disabled={deleting}
          tooltip={menuLabel}
          ariaLabel={menuLabel}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={event => {
            event.stopPropagation();
            if (!deleting) actions.current.toggleMenu(event, id);
          }}
        >
          <IconMore size={14} />
        </TooltipButton>
        {creator && <CreatorControl slot="disclosure" />}
      </div>
    </div>
  );
});

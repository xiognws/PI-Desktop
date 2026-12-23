import { useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { IconBranch, IconFolder, IconMonitor } from "../../../components/icons";
import { ProjectSwitcherMenu } from "../../../components/ProjectSwitcherMenu";
import { projectNameOf } from "../../../lib/import-groups";
import { refreshGitStats, useGitLineStats } from "../../../lib/git-line-stats";
import { isRemoteSession } from "../../../lib/remote-session-safety";
import { normalizeProjectPath } from "../../../lib/sidebar-preferences";
import { waitingHintsEnabled } from "../../../lib/waiting-hints";
import { useAppStore } from "../../../stores/app-store";
import { ComposerBranchMenu } from "./ComposerBranchMenu";
import { WaitingHints } from "./WaitingHints";

/**
 * Where this conversation runs, in a quiet row under the composer: the
 * machine and project on the left, the branch and the working tree's line
 * totals on the right, the way an editor names its buffer's surroundings.
 *
 * The left slot only holds the location while the hint line is switched off.
 * With the switch on (the default) the hint is resident there and the
 * location joins the branch and totals on the right, so the row carries the
 * same height in every state and the transcript above never moves when a turn
 * starts or settles.
 *
 * The totals are git's own — staged and unstaged tracked changes against HEAD,
 * read through the same diff collector the Work Panel uses. Untracked files
 * are deliberately left out. The numbers are owned per project by a shared
 * store, so every session of the same checkout reads one copy and switching
 * sessions paints the last known totals immediately; they refresh when a turn
 * settles and when the window regains focus.
 */
export function ComposerEnvironmentBar() {
  const { t } = useTranslation();
  const workspace = useAppStore((s) => s.workspace);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const isRunning = useAppStore((s) => s.isRunning);
  const activeSession = useAppStore((s) =>
    s.activeSessionId
      ? s.sessions.find((session) => session.id === s.activeSessionId)
      : undefined,
  );
  const refreshProject = useAppStore((s) => s.refreshProject);
  const hintsEnabled = useAppStore((s) => waitingHintsEnabled(s.settings));

  const remote = isRemoteSession(activeSession);
  const projectPath = remote
    ? ""
    : activeSession
      ? activeSession.projectPath?.trim() ?? ""
      : workspace?.path?.trim() ?? "";
  // The workspace name and branch describe the open project only; a session
  // that belongs to another project is named by its own path and says nothing
  // about a branch this window never read.
  const isOpenProject =
    !!projectPath && normalizeProjectPath(workspace?.path) === normalizeProjectPath(projectPath);
  const projectLabel = remote
    ? activeSession?.remoteWorkspaceLabel?.trim() || activeSession?.remoteProjectId || ""
    : projectPath
      ? (isOpenProject ? workspace?.name : "") || projectNameOf(projectPath)
      : "";
  const branch = !remote && isOpenProject && workspace?.branch ? workspace.branch : "";
  const locationLabel = remote
    ? activeSession?.remoteHostLabel?.trim() || activeSession?.remoteHostKey || t("composerEnvironment.remote")
    : t("composerEnvironment.local");

  // Totals belong to the project, not to this conversation: every session of
  // the same checkout subscribes to one stored entry, so switching sessions
  // paints what is already known instead of blanking the row behind a refetch.
  // The project identity is the shared cache key: local sessions use the
  // checkout path (falling back to the project label when a session has no
  // path yet), remote sessions their remote workspace label. Both keep working
  // exactly as before; only the ownership of the numbers moved.
  const gitStatsKey = remote ? projectLabel : projectPath || projectLabel;
  const stats = useGitLineStats(gitStatsKey);

  const refreshStats = useCallback(() => {
    // A temporary chat owns no project, so there is no checkout to describe.
    if (!gitStatsKey) return;
    refreshGitStats(gitStatsKey, activeSessionId);
  }, [gitStatsKey, activeSessionId]);

  // A running turn is mid-edit: wait for it to settle before asking git.
  useEffect(() => {
    if (isRunning) return;
    refreshStats();
  }, [isRunning, refreshStats, workspace?.path]);

  // A branch switch changes both halves of the row: `.git/HEAD` (which the host
  // reads into `workspace.branch`) and the totals, because the diff is now
  // against a different base. Re-read both rather than patching one by hand.
  const afterBranchSwitch = useCallback(() => {
    void refreshProject(projectPath).then(() => refreshStats());
  }, [projectPath, refreshProject, refreshStats]);

  // Files also change outside the app; focus is when the user comes back.
  useEffect(() => {
    const onFocus = () => refreshStats();
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshStats();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refreshStats]);

  const location = (
    <>
      <span
        className="composer-environment-item"
        title={
          remote
            ? t("composerEnvironment.remoteTitle", { host: locationLabel })
            : t("composerEnvironment.localTitle")
        }
      >
        <IconMonitor size={12} aria-hidden />
        <span className="composer-environment-text">{locationLabel}</span>
      </span>
      {projectLabel ? (
        remote ? (
          <span className="composer-environment-item" title={projectLabel}>
            <IconFolder size={12} aria-hidden />
            <span className="composer-environment-text">{projectLabel}</span>
          </span>
        ) : (
          // Clicking the project opens the same menu the home hero uses: one
          // list, one rule for what "current" means (see ProjectSwitcherMenu).
          <ProjectSwitcherMenu name={projectLabel} path={projectPath} variant="bar" />
        )
      ) : null}
    </>
  );

  return (
    <div className="composer-environment" data-testid="composer-environment">
      {hintsEnabled ? (
        <div className="composer-environment-group composer-environment-hints">
          <WaitingHints />
        </div>
      ) : (
        <div className="composer-environment-group">{location}</div>
      )}
      {hintsEnabled || branch || stats ? (
        <div className="composer-environment-group composer-environment-right">
          {hintsEnabled ? location : null}
          {branch ? (
            remote || !activeSessionId ? (
              <span className="composer-environment-item" title={t("composerEnvironment.branchTitle")}>
                <IconBranch size={12} aria-hidden />
                <span className="composer-environment-text">{branch}</span>
              </span>
            ) : (
              // The branch is clickable only where the host can act on it: a
              // local checkout with a session to resolve it from.
              <ComposerBranchMenu sessionId={activeSessionId} branch={branch} onSwitched={afterBranchSwitch} />
            )
          ) : null}
          {stats ? (
            <span
              className="composer-environment-counts"
              title={t("composerEnvironment.changedFiles", { files: stats.files })}
              aria-label={t("chat.reviewChangeCounts", {
                additions: stats.additions,
                deletions: stats.deletions,
              })}
            >
              <span className="composer-environment-add">+{stats.additions}</span>
              <span className="composer-environment-del">−{stats.deletions}</span>
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

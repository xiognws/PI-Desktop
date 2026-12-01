import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconBranch, IconFolder, IconMonitor } from "../../../components/icons";
import { api } from "../../../lib/api";
import { projectNameOf } from "../../../lib/import-groups";
import { isRemoteSession } from "../../../lib/remote-session-safety";
import { normalizeProjectPath } from "../../../lib/sidebar-preferences";
import { useAppStore } from "../../../stores/app-store";

type GitLineStats = { additions: number; deletions: number; files: number };

/**
 * Where this conversation runs, in a quiet row under the composer: the
 * machine and project on the left, the branch and the working tree's line
 * totals on the right, the way an editor names its buffer's surroundings.
 *
 * The totals are git's own — staged and unstaged changes against HEAD, plus
 * untracked files — read through the same diff collector the Work Panel uses,
 * so they describe the checkout rather than the conversation. They refresh
 * when a turn settles, when the session or project changes, and when the
 * window regains focus.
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

  const [stats, setStats] = useState<GitLineStats | null>(null);
  const requestRef = useRef(0);

  const refreshStats = useCallback(() => {
    // A temporary chat owns no project, so there is no checkout to describe.
    if (!projectLabel) {
      requestRef.current += 1;
      setStats(null);
      return;
    }
    const request = ++requestRef.current;
    void api
      .workspaceDiff(activeSessionId ?? undefined)
      .then((diff) => {
        if (request !== requestRef.current) return;
        setStats(
          diff.repo && !diff.clean
            ? {
                additions: diff.files.reduce((sum, file) => sum + file.additions, 0),
                deletions: diff.files.reduce((sum, file) => sum + file.deletions, 0),
                files: diff.files.length,
              }
            : null,
        );
      })
      .catch(() => {
        if (request === requestRef.current) setStats(null);
      });
  }, [activeSessionId, projectLabel]);

  // A running turn is mid-edit: wait for it to settle before asking git.
  useEffect(() => {
    if (isRunning) return;
    refreshStats();
  }, [isRunning, refreshStats, workspace?.path]);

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

  useEffect(() => () => {
    requestRef.current += 1;
  }, []);

  return (
    <div className="composer-environment" data-testid="composer-environment">
      <div className="composer-environment-group">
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
          <span
            className="composer-environment-item"
            title={remote ? projectLabel : projectPath || projectLabel}
          >
            <IconFolder size={12} aria-hidden />
            <span className="composer-environment-text">{projectLabel}</span>
          </span>
        ) : null}
      </div>
      {branch || stats ? (
        <div className="composer-environment-group composer-environment-right">
          {branch ? (
            <span className="composer-environment-item" title={t("composerEnvironment.branchTitle")}>
              <IconBranch size={12} aria-hidden />
              <span className="composer-environment-text">{branch}</span>
            </span>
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

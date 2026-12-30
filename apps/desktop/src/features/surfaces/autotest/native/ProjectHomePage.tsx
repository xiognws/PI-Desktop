/**
 * The AutoTest home: the project list, drawn by the client.
 *
 * The surface's pane is one box that two things can fill — the embedded Vue
 * workbench, and a page the client draws itself. The workbench is where a project
 * is opened, and it is also the only thing that ever supplied a project id, so
 * when it is not on screen this pane used to be an empty rectangle: seven menu
 * steps and the overview gated on a project that could not be chosen, with no
 * message and nothing to click. That is the state this page removes.
 *
 * It is deliberately small. Opening a project is the whole job: the pipeline
 * overview, the recipe book and the seven steps are what a project is made of,
 * and they are reachable the moment one is open. Creating, renaming and deleting
 * a project stay in the workbench, which owns that write path; the header offers
 * the workbench's own window for exactly those tasks instead of growing a second
 * implementation of them here.
 *
 * Every visible string is an i18n key, every control is a shared primitive, and
 * the engine's numbers and names are shown verbatim.
 */

import { useTranslation } from "react-i18next";
import { Button, Panel, TooltipButton } from "../../../../components/ui";
import { IconChevronRight, IconRefresh } from "../../../../components/icons";
import { api } from "../../../../lib/api";
import { projectLabel, type ProjectRow } from "./project-list";
import { useProjectList } from "./use-project-list";

/** One project: what it is called, what it is for, and the way in. */
function ProjectRowItem({
  project,
  onOpen,
}: {
  project: ProjectRow;
  onOpen: (projectId: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <li className="autotest-native-step" data-project={project.id}>
      <div className="autotest-native-step-body">
        <div className="autotest-native-step-head">
          <span className="autotest-native-step-name">{projectLabel(project)}</span>
          {project.type ? <span className="autotest-native-step-hint">{project.type}</span> : null}
        </div>
        {project.description ? (
          <p className="autotest-native-step-evidence">{project.description}</p>
        ) : null}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="autotest-native-open"
        data-nav="autotest-home-open"
        onClick={() => onOpen(project.id)}
      >
        {t("autotest.home.open")}
        <IconChevronRight size={13} />
      </Button>
    </li>
  );
}

export function ProjectHomePage({
  port,
  onOpen,
}: {
  /** The engine's loopback port, from the surface's service snapshot. */
  port: number | undefined;
  /** Take the surface to one project's pipeline overview. */
  onOpen: (projectId: string) => void;
}) {
  const { t } = useTranslation();
  const list = useProjectList(port);

  return (
    <div className="autotest-native" data-nav="autotest-home">
      <div className="autotest-native-inner">
        <header className="autotest-native-head">
          <div className="autotest-native-head-copy">
            <h2 className="autotest-native-title">{t("autotest.home.title")}</h2>
            <p className="autotest-native-lede">{t("autotest.home.lede")}</p>
          </div>
          <div className="autotest-native-head-actions">
            <TooltipButton
              type="button"
              className="icon-btn icon-btn-square"
              tooltip={t("autotest.home.refresh")}
              ariaLabel={t("autotest.home.refresh")}
              data-nav="autotest-home-refresh"
              onClick={list.reload}
            >
              <IconRefresh size={15} />
            </TooltipButton>
            {/* Managing projects is the workbench's write path; this window is
                the one place that already has it. */}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-nav="autotest-home-open-window"
              onClick={() => void api.autotestWorkbenchOpenWindow().catch(() => undefined)}
            >
              {t("autotest.surface.openWindow")}
            </Button>
          </div>
        </header>

        {list.status === "loading" ? (
          <p className="autotest-native-placeholder" role="status">
            {t("autotest.home.loading")}
          </p>
        ) : list.status === "failed" ? (
          <Panel className="autotest-native-notice">
            <p className="autotest-native-notice-title">{t("autotest.home.failedTitle")}</p>
            <p className="autotest-native-notice-detail">
              {list.error || t("autotest.home.failedDetail")}
            </p>
            <Button type="button" variant="secondary" size="sm" onClick={list.reload}>
              {t("autotest.home.retry")}
            </Button>
          </Panel>
        ) : list.projects.length === 0 ? (
          <p className="autotest-native-placeholder" role="status">
            {t("autotest.home.empty")}
          </p>
        ) : (
          <ol className="autotest-native-steps" data-nav="autotest-home-projects">
            {list.projects.map((project) => (
              <ProjectRowItem key={project.id} project={project} onOpen={onOpen} />
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}

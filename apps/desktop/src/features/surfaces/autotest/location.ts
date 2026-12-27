/**
 * Reading the workbench's route, from the surface's side.
 *
 * The page is the authority on where it is: the workbench routes itself when a
 * project card is opened, and all the surface ever sees is the path the main
 * process reports for it. These helpers turn that path into the two facts the
 * sidebar needs — which project is open, and therefore whether the rows that
 * need one are reachable — so the rule lives in one place instead of being
 * repeated as an inline expression per row.
 */

export type AutotestLocation = { projectId: string; view: string };

/** `/project/<id>/<view>` → id and view; `/` → neither. */
export function parseLocation(path: string): AutotestLocation {
  const match = /^\/project\/([^/]+)(?:\/([^/?#]+))?/.exec(path);
  if (!match) return { projectId: "", view: "" };
  return { projectId: decodeURIComponent(match[1]), view: match[2] ?? "" };
}

/**
 * `aria-disabled` for a row that needs an open project.
 *
 * The overview, the recipe book and the seven steps all ask the same question,
 * and they have to answer it the same way: a menu where some rows open and
 * others do not, in the same state, reads as broken rather than as gated.
 */
export function projectRowDisabled(projectId: string): true | undefined {
  return projectId ? undefined : true;
}

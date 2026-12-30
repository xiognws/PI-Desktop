/**
 * The project list, read out of the engine's `GET /api/projects`.
 *
 * The workbench's home page is where a project is opened, and it lives in the
 * `WebContentsView` — another process. This pane therefore has to be able to
 * answer "which projects exist" on its own, or an unattached view leaves the
 * surface with no way in at all: every row of the menu is gated on a project id
 * that only that page could have supplied.
 *
 * The payload arrives as `unknown` because it is HTTP: the engine adds `id` to
 * whatever `project.json` held, older projects may carry fewer fields, and a
 * directory without a readable `project.json` is skipped by the engine rather
 * than reported. A field this file does not know about must degrade to "nothing
 * to show" instead of throwing inside a render.
 *
 * Pure and React-free on purpose: the mapping from payload to row is the part
 * that can be wrong without looking broken, so it is testable without a renderer.
 * Copy is not decided here — the page owns the words via i18n.
 */

/** One project, as the page lists it. */
export type ProjectRow = {
  /** The directory name on the engine's side; opaque, and the route segment. */
  id: string;
  name: string;
  description: string;
  /** The engine's own vocabulary (`ECU`, `座舱`, …); shown verbatim. */
  type: string;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/**
 * `{projects: [...]}` → rows.
 *
 * An entry with no id is dropped: the id is the only way to open the project, so
 * a row without one would be a button that cannot do anything.
 */
export function parseProjects(payload: unknown): ProjectRow[] {
  const body = asRecord(payload);
  const projects = Array.isArray(body.projects) ? body.projects : [];
  return projects
    .map((item) => {
      const project = asRecord(item);
      return {
        id: asText(project.id),
        name: asText(project.name),
        description: asText(project.description),
        type: asText(project.type),
      };
    })
    .filter((project) => project.id.length > 0);
}

/** The name to show: the project's own, or the directory that stands in for it. */
export function projectLabel(project: ProjectRow): string {
  return project.name || project.id;
}

/**
 * Which AutoTest views the client draws itself.
 *
 * The workbench is a Vue application behind a `WebContentsView`, and it is being
 * replaced one page at a time. During that period a route is either native — a
 * React page inside the pane, with the native view detached — or still the
 * workbench. The two can never be on screen together: a `WebContentsView` draws
 * above renderer content, so a view left attached would cover the React page
 * rather than sit behind it.
 *
 * That makes this set the single answer to "is the workbench attached?", which
 * is why it lives outside the shell as a pure function: the wrong answer is not
 * a visual glitch, it is a blank pane or a ghost of the old page.
 */

import { AUTOTEST_OVERVIEW_VIEW, AUTOTEST_WIKI_VIEW } from "../pipeline";

/** The views whose first React page has replaced them. */
export const NATIVE_AUTOTEST_VIEWS: ReadonlySet<string> = new Set([
  AUTOTEST_OVERVIEW_VIEW,
  AUTOTEST_WIKI_VIEW,
]);

/** True when the route is drawn by the client instead of the workbench. */
export function isNativeAutotestView(view: string): boolean {
  return NATIVE_AUTOTEST_VIEWS.has(view);
}

/**
 * Whether the workbench must be attached right now.
 *
 * Three conditions, all of them necessary: the surface owns the window, no
 * window-level overlay is covering it, and the route is not one the client
 * draws. A native route detaches — not hides behind something, and not
 * "draws over it later" — because nothing in the renderer can paint above a
 * `WebContentsView`.
 */
export function shouldAttachWorkbench(input: {
  /** The AutoTest surface is the one on screen (and not Settings). */
  active: boolean;
  /** A window-level overlay (global search) is up. */
  overlaysOpen: boolean;
  /** The workbench's own route, as last polled. */
  view: string;
}): boolean {
  if (!input.active || input.overlaysOpen) return false;
  return !isNativeAutotestView(input.view);
}

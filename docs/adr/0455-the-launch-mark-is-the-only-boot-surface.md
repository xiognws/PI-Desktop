# ADR 0455: The launch mark is the only boot surface

- Status: Accepted
- Date: 2026-12-09
- Related: ADR 0338 (superseded), ADR 0332 (macOS window surface),
  decisions-log D712 (supersedes D679), issue #831 (startup watchdog),
  `docs/spec/04-ux/07-ui-design-system.md` §8.3,
  `docs/spec/04-ux/09-interaction-patterns.md` §1.14,
  `docs/spec/06-delivery/04-e2e-test-plan.md` (E2E-076)

## Context

Three boot surfaces had accumulated: the launch mark window owned by Electron
main, the renderer's brand splash (`StartupSplash`), and the user-supplied
startup animation (D679 / ADR 0338) that could replace the splash with a video.
Each was introduced for a reason, but together they produced a launch the user
could not predict:

- The launch mark was created without waiting for its page to paint. A fixed
  head start raced the module graph of the composition root, so on a cold or
  loaded machine the icon was often never visible at all.
- The renderer splash then took over for a second visible stage, and a
  configured video added a third. Users asked for one thing: double-click the
  executable, see the product's icon, and land in the session window.
- The animation carried a host-owned `pi-startup:` scheme, a data-directory
  mirror, a settings card, IPC, preload decoding, a dedicated E2E script, and
  a set of failure modes (unplayable, truncated, looping files) that only
  existed because the surface played user media.

## Decision

A launch has exactly one boot surface: the **launch mark** window rendered by
Electron main (`electron/main/startup-splash.ts`, `startup-splash-html.ts`).

- `entry.ts` waits for the mark's page to paint (`whenPainted`, a
  double-`requestAnimationFrame` probe with a 1.5s ceiling) before importing
  the composition root, instead of using a fixed delay. The icon is therefore
  visible before the main-thread work that used to hide it begins.
- The main window stays hidden until the renderer acknowledges
  `menuRendererReady`. The renderer sends it only after two animation frames
  past `ready` — the shell has painted — or as soon as the startup recovery
  surface is up (`startupPhase !== "starting"`). The first visible frame of the
  main window is therefore never empty, and no splash is needed to cover it.
- The launch mark closes on the main window's `show` event, with a 60s safety
  timer and `before-quit` behind it.
- The renderer paints no boot splash. `StartupSplash`, `StartupAnimation`, the
  `pi-startup:` scheme, the `<dataDir>/startup/` mirror, the settings card, the
  IPC channels, the preload field, the catalog keys, and the dedicated E2E
  script are removed.
- The startup watchdog (issue #831) is unchanged: at 30s the slow hint, at 180s
  the recovery surface. It is the only other boot-time surface the renderer
  owns, and it is an actionable error surface, not a splash.

## Consequences

- The visible launch is the product's icon, then the session UI. There is no
  intermediate stage to style, animate, configure, or fail.
- The paint gate makes the mark reliable without making a fast launch slower:
  it waits for the mark's own frame, not for a target duration.
- A slow-but-successful boot shows the icon until the shell is painted; a failed
  boot shows the recovery surface, which the renderer acknowledges so the window
  is not left behind the mark.
- The animation feature is gone without migration: the settings key is ignored
  by a newer build, and a video left in `<dataDir>/startup/` has no effect. No
  user data is deleted; the folder is simply no longer read.
- ADR 0338 stays in the record for the reasoning behind D679 and its
  supersession by D712.

## Alternatives

- **Keep the renderer splash and only fix the mark's timing.** The mark's paint
  race is fixed either way, but the splash is a second full-window surface that
  exists to cover an empty first frame. Acknowledging the painted frame instead
  removes the reason it exists.
- **Keep the user-supplied animation and drop only the splash.** The animation
  has no fallback surface of its own and inherits every failure mode of playing
  user media during boot; it also keeps a host scheme and a data-directory
  mirror alive for one optional cosmetic stage.
- **Shorten the splash instead of removing it.** Any dwell is still a stage the
  user did not ask for, and the icon already communicates "starting".

# Tab menus and local moves: desktop verification

December 20, 2026 · Apple M4, 16 GiB RAM, macOS 15.8.3, Electron 43.6.0,
Playwright 1.62.1, Node 26.13.0. The original build had tree-to-folder moves,
but no tab menu or tab-to-folder drag. The new build adds those interactions
without a clear change in the latency of the existing ones on this fixture.

## Measurements

Median in milliseconds (minimum–maximum) of five runs after one warm-up.
[Baseline samples](before.json) and [candidate samples](after.json) include
the warm-up as the first element of each array.

| Action | Baseline `9bdac0f` | Candidate `3016a42` |
| --- | ---: | ---: |
| File context menu | 31.7 (31.4–47.9) | 31.3 (31.0–47.7) |
| Folder context menu | 31.5 (29.9–33.2) | 31.1 (29.1–32.6) |
| Background document tab context menu | Not available | 31.2 (29.8–31.9) |
| Tree drop to visible destination row | 45.6 (44.5–46.7) | 44.8 (43.4–45.3) |

The [Electron test](../../../tests/electron/verify-menus.cjs) drives real
pointer input in a sandboxed production view with local files, a temporary
profile and the watcher off. The clock starts on `contextmenu` or `drop` in
the renderer. It stops two animation frames after the menu item or destination
row appears in the DOM. This is a visibility estimate, not a measurement of
the physical display. The move sample alternates a seven-byte file between two
folders and checks the bytes on disk each time. It includes the move and tree
refresh, not pointer travel or the optional hover delay. The tab-to-folder
gesture is a separate functional check, not the timed tree move.

Both versions used the same machine and fixture. These short timings include
frame scheduling; sub-millisecond median differences do not demonstrate a
speedup. This is not a large-file transfer, cold start or cross-volume benchmark.

## Installed PI-Desktop

The official package was installed through the Rust Host in an isolated
PI-Desktop 0.25.0 profile (`665a56c9`). The test opens the plugin from the
work panel, edits `src/notes.txt`, switches to `readme.txt`, right-clicks the
background draft and drags it to `archive`. Saving writes the draft to
`archive/notes.txt`. Cut and Paste here then move it back to `src`.
This path verifies functionality in a narrow panel, not timing.

| Background tab | After drag and save | Folder menu after Cut |
| --- | --- | --- |
| ![Chinese tab menu](installed-menu.png) | ![Saved at the new path](installed-moved.png) | ![Paste into the original folder](installed-paste.png) |

## Isolated Electron interactions

![File menu in the dark theme](file-menu.png)

![Hover expands the destination and highlights the drop target](drag.png)

![A single close confirmation identifies both drafts](confirm.png)

The test also checks cancellation, saving multiple drafts, an external write
conflict, refusing a same-name destination, root drops, an empty folder, cut
cancellation, folder refresh, protecting drafts from deletion, and keyboard
access to the last action at 390 × 240. Explorer and history-location checks
cover diff and commit tabs. Local moves are distinct from Composer references.
Remote writes, OS imports, Windows and Linux were not tested on hardware.

## Reproduce

Use the [test environment and installed-package instructions](../../../tests/electron/README.md).
Set `BASELINE_DIR` to the original checkout or its prepared runtime. The
production bundles and main handlers were byte-checked against Git before
reporting. The only subsequent changes for this report are documentation,
screenshots and raw data.

```sh
(cd views-src && pnpm typecheck && pnpm build && pnpm verify)
node scripts/prepare-package.mjs
devkit="$PI_DESKTOP_DIR/packages/plugin-devkit/dist/cli.js"
node "$devkit" check dist/runtime
node "$devkit" pack dist/runtime --out dist
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export PI_DESKTOP_DIR PI_DESKTOP_HOST_BIN
export FM_PACKAGE="$PWD/dist/pi.file-manager-0.14.0.piplug"
export PDF_PLUGIN_DIR="$PWD/dist/runtime"
PDF_PLUGIN_DIR="$BASELINE_DIR" PDF_EVIDENCE_DIR="$PWD/dist/before" \
  node tests/electron/verify-menus.cjs --baseline
PDF_EVIDENCE_DIR="$PWD/dist/after" node tests/electron/verify-menus.cjs
PDF_EVIDENCE_DIR="$PWD/dist/after" node tests/electron/verify-menus.cjs --installed
for suite in doc-tabs explorer history-location loading workbench scale; do
  node "tests/electron/verify-$suite.cjs" || exit 1
done
FM_COMPOSER_DRAG_TEST=1 node tests/electron/verify-explorer.cjs
node tests/electron/verify-scale.cjs --installed
```

- Baseline: `9bdac0f7442bc04eb5312e53fddf83ec948dec04`.
- Tested code: `3016a423d84dd2dc24c5dd7d11c5e9bf778d1af0`.
- Installed package SHA-256: `abc420625f1f0c66db9939af9abe4b77e3191fb0552ca0cf9e72bd227a10cedf`.

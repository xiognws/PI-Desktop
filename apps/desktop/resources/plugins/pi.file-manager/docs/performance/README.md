# Large workspaces: desktop measurements and interaction checks

Measured on December 20, 2026. Expanding a 3,600-file directory took **27.0 ms**
instead of **210.4 ms** to show the first child (median, **87.2% less time**).
The last file is now accessible both in Explorer and in commit details. The old
view stopped at 3,000 directory entries and 100 changed files respectively.

## Results

Time in milliseconds, **median (minimum–maximum)** of five measured runs after
one warm-up. Raw samples in run order, including warm-up: [before](before.json)
and [after](after.json). An incomplete result is not a full-load timing.

| Operation | Before: `ffabf50` | After: `1f8a9fb` |
| --- | ---: | ---: |
| Expand 3,600-file directory to first child, frame estimate | 210.4 (201.6–232.3) | 27.0 (25.1–28.7) |
| Mounted tree items at that point (count) | 3,006 | 37 |
| Read all 900 entries in a smaller directory | 21.3 (21.0–22.9) | 6.8 (6.0–39.6) |
| First directory response, 3,600 entries | 68.3 (67.7–78.6), 3,000 then stops | 5.5 (4.9–6.7), first 512 |
| Read all 3,600 directory entries | Incomplete | 24.6 (23.1–25.5) |
| First commit file list and initial patch | 103.2 (98.5–108.7), 100 then stops | 75.3 (69.1–76.6), first 128 |
| Read all 3,600 commit paths, including initial patch | Incomplete | 325.7 (313.9–337.6) |
| Select `library/item-0099.ts` and read its patch | 103.7 (98.5–112.7) | 68.3 (60.3–74.3) |
| Read 2,100 untracked paths in Changes | `GIT_LIMIT` | 80.3 (69.0–94.4) |

The smaller directory's median fell 68.1%, but one new run took 39.6 ms,
slower than any baseline sample. Patch selection took 34.1% less time at the
median; the new response carries the selected patch without resending the
file list (`select.count` is zero). These numbers describe this local fixture,
not cold-start performance, a tail-latency guarantee or a memory benchmark.

## What the timings measure

- Same Apple M4, 16 GiB, macOS 15.8.3, Node 26.13.0, Apple Git 2.39.5,
  Electron 43.6.0 and Playwright 1.62.1. Each version used a fresh temporary
  profile and an equivalent generated Git repository on local storage.
- Baseline `ffabf503ebcde305da8c89a5dee89d15edceddeb`; tested code
  `1f8a9fb1323c65f7300201f0703f914ae9878bbb`. The evidence-only commit does
  not change the runtime. The same [harness](../../tests/electron/verify-scale.cjs)
  ran the checked-in baseline and the candidate's prepared runtime.
- The isolated Electron view uses the production bundle, sandboxed preload,
  real plugin handlers, filesystem and Git. Renderer `performance.now()`
  measures bridge round trips. `first` ends at the first response; `total`
  follows successive cursors without rendering between requests. This does
  not include drawing all rows or fetching every patch. The first responses
  differ in size, so they are reported separately from full reads.
- `expand.frame` is a separate UI measurement after the bridge runs: from a
  DOM click until the first child exists and two animation frames have fired.
  It approximates visibility, not physical display time. `expand.mounted`
  counts all mounted tree rows, including siblings. No application startup or
  package installation time is included.
- The installer check used PI-Desktop 0.25.0 (`665a56c9`), its Rust Host and
  a separate profile. It verifies the installed interaction path, not timings.
  Tested package SHA-256:
  `3c3267998ea0ed4f88b2ea3da5f6890ef2366b10995b5d96440df43993b7bd04`.

## Interaction checks

1. **Installed PI-Desktop:** install the `.piplug` through the Host, launch
   File Manager from the work panel, open the unmerged tip, then filter the
   3,600-file import to `3599` and inspect the last patch in a narrow panel.

   ![Installed plugin: one match out of 3,600 and its patch](installed.png)

2. **History:** switch between current and all local branches, inspect the
   unmerged tip, follow a merge and select the last file. The fixture has
   108 local branches and 62 commits. Paging reaches the root commit. The
   test also reads the end of a 2,401-line file and verifies that a delayed
   response cannot overwrite a newer selection.

   ![Local graph, branch labels, merge and last file in a large commit](graph.png)

   ![Chinese light theme after loading the oldest commit](history.png)

3. **Explorer, Search and Changes:** navigate by keyboard, scroll to the end,
   open the last library file, then reach the final rows of 6,600 search
   results and 2,100 untracked files. Only the viewport and nearby rows mount.

   ![Explorer opens item-3599.ts](explorer.png)

   ![End of 6,600 search results](search.png)

   ![End of 2,100 untracked changes](changes.png)

## Reproduce

Run from this checkout with the [desktop test dependencies](../../tests/electron/README.md)
and a built PI-Desktop checkout. Set `BASELINE_DIR` to an unmodified checkout
of `ffabf50`, `PI_DESKTOP_DIR` to the built desktop checkout, and
`PI_DESKTOP_HOST_BIN` to its Host executable. Use absolute paths. The example
reuses Electron from the desktop checkout and Playwright from `tests/electron`.

```sh
(cd views-src && pnpm typecheck && pnpm verify && pnpm build)
node scripts/prepare-package.mjs
devkit="$PI_DESKTOP_DIR/packages/plugin-devkit/dist/cli.js"
node "$devkit" check dist/runtime
node "$devkit" pack dist/runtime --out dist
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export PDF_ELECTRON_DIR="$PI_DESKTOP_DIR/apps/desktop"
export PDF_PLUGIN_DIR="$PWD/dist/runtime"
export PI_DESKTOP_DIR PI_DESKTOP_HOST_BIN
export FM_PACKAGE="$PWD/dist/pi.file-manager-0.14.0.piplug"
PDF_PLUGIN_DIR="$BASELINE_DIR" PDF_EVIDENCE_DIR="$PWD/dist/before" \
  node tests/electron/verify-scale.cjs --baseline
PDF_EVIDENCE_DIR="$PWD/dist/after" node tests/electron/verify-scale.cjs
PDF_EVIDENCE_DIR="$PWD/dist/after" node tests/electron/verify-scale.cjs --installed
for suite in explorer loading history-location workbench doc-tabs; do
  node "tests/electron/verify-$suite.cjs" || exit 1
done
```

Type checking, plugin verification, production build, official package checks,
the scale and installation checks, and the five regression suites passed.
The separate Git verifier exercises first and last windows in a 30,000-path
tree with over 8 MiB of raw diff output; this is not a timed full traversal.

## Scope and limits

The graph is local and read-only. Its interaction model draws on the
[VS Code Source Control Graph](https://code.visualstudio.com/docs/sourcecontrol/overview)
and uses [Git topological ordering](https://git-scm.com/docs/git-log#Documentation/git-log.txt---topo-order).
Directory and commit pages are batch sizes, not total row caps. Directory
names are still sorted up front. The raw diff is streamed into a bounded
window; missing windows can require another Git traversal. Virtualization
limits mounted rows, not the total memory occupied by loaded metadata.

Path and sensitive-file checks, binary handling, the 96 KiB per-blob history
preview budget, buffered command limits and timeouts, and batch write guards
remain in place. The remote adapter was tested with 3,001 synthetic Host
entries, not a live SSH server. No Windows or Linux desktop measurements
were made.
